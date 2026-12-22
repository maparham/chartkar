"""The candle cache's read-time repair: split adjustment of unadjusted
history and stale pre-split prints (see core/candle_clean.py), installed on CANDLE_CACHE at startup so every reader
of window()/recent() gets it: the chart routes, derived timeframes (they fold
cache reads), the live stream seeds, backtests and the agent tools. Pattern
search reads the sqlite store directly and repairs its own arrays with the
same rules (pattern_series.py); install() hands it the split list.

On top of the pure repair, three things need I/O:

- The bars around a split, read from the store, to tell whether this series
  was left unadjusted (it jumps by the ratio there), and where that
  unadjusted run begins. The answer is memoized per series and split, and
  checked on every use against the stored bar just before the jump and the
  store's oldest edge: a broker that adjusts later can rewrite the one, and
  a backfill moves the other.

- The previous bar, when a window starts exactly on the bad bar (a scroll-back
  page or a recent(n) can), read from the store.
- An intraday rebuild of a repaired DAY or WEEK bar from its HOUR bars. The
  clamp alone loses the real high of a split day (BKNG: 176.12 clamped vs
  176.825 traded); the hourly bars still hold it. Closed bars only, memoized
  per process, and dropped for the clamp when the hours do not end where the
  bar does.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import replace
from datetime import datetime, timezone
from typing import Protocol

from chartkar.core.candle_cache import CandleCache, CandleKey
from chartkar.core.candle_clean import (
    _ADJ_TOL,
    NO_THRESHOLD_BROKERS,
    Adjustment,
    Split,
    adj_range,
    adjustable,
    lone_prints,
    adjust_for_splits,
    needs_prev,
    ratio_step,
    repair_stale_prints,
    split_boundary,
    suspect_indices,
)
from chartkar.core.models import Candle, Resolution

log = logging.getLogger(__name__)

_REBUILD_FROM = {Resolution.DAY.value: Resolution.HOUR, Resolution.WEEK.value: Resolution.HOUR}
_REBUILD_CLOSE_TOL = 0.02
# A rebuilt bar may reach past the clamped one (the clamp loses the real
# extreme), but not by this much: that is an unadjusted hour, not a trade.
_REBUILD_MAX_STRETCH = 1.25
# A read never waits longer than this for Yahoo's split list. A slow first
# lookup still lands in the cache for the next read.
_SPLITS_WAIT_S = 2.0

FetchFiner = Callable[[CandleKey, str, int, int], Awaitable[list[Candle]]]


class SplitSource(Protocol):
    async def get(self, epic: str) -> list[Split]: ...


def _ts(bar: Candle) -> int:
    return int(bar.time.timestamp())


def _stamp(ts: int) -> str:
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%d %H:%M")


def make_repair_hook(
    cache: CandleCache,
    splits: SplitSource,
    fetch_finer: FetchFiner,
    *,
    now: Callable[[], float] = time.time,
):
    rebuilt: dict[tuple[CandleKey, int], Candle] = {}
    logged: set[tuple[CandleKey, int]] = set()
    # (series, split ts) -> (adjustments, the raw close of the stored bar
    # before the split jump or None without one, the store's oldest edge).
    memo: dict[tuple[CandleKey, int], tuple[list[Adjustment], float | None, int | None]] = {}

    async def listed_splits(epic: str) -> list[Split]:
        try:
            return await asyncio.wait_for(splits.get(epic), _SPLITS_WAIT_S)
        except Exception as e:  # noqa: BLE001 - no list means no adjustment
            log.info("split list for %s unavailable: %s", epic, e)
            return []

    async def ref_close(key: CandleKey, adjs: list[Adjustment]) -> float | None:
        main = [a for a in adjs if a.end - a.start != 1]  # not a lone bar
        if not main:
            return None
        before = await cache.bar_before(key, main[0].end)
        return before.close if before is not None else None

    async def find(
        key: CandleKey, res_seconds: int, bars: list[Candle], s: Split
    ) -> list[Adjustment] | None:
        """What `s` needs: [] for nothing, None when the store cannot tell yet."""
        span = adj_range(res_seconds)
        lo, hi = s.ts - span, s.ts + span
        near = {_ts(c): c for c in await cache.bars_between(key, lo, hi)}
        near.update((_ts(c), c) for c in bars if lo <= _ts(c) <= hi)
        ordered = [near[t] for t in sorted(near)]
        b = split_boundary(ordered, s, res_seconds)
        found = [Adjustment(t, t + 1, 1 / s.ratio) for t in lone_prints(ordered, s, res_seconds)]
        if b is None:
            return None
        if b:
            start = 0
            for t, older, newer in await cache.steps_up(
                key, b, s.ratio / _ADJ_TOL, s.ratio * _ADJ_TOL
            ):
                if ratio_step(newer, older, s.ratio):
                    start = t
                    break
            found.append(Adjustment(start, b, s.ratio))
        return found

    async def adjustments(
        key: CandleKey, res_seconds: int, bars: list[Candle], listed: list[Split]
    ) -> list[Adjustment]:
        first = _ts(bars[0])
        span = adj_range(res_seconds)
        out: list[Adjustment] = []
        oldest = await cache.oldest_ts(key)
        for s in listed:
            if s.ts + span < first or not adjustable(s.ratio):
                continue  # the window starts after any jump this split made
            hit = memo.get((key, s.ts))
            if hit is not None and (
                oldest != hit[2] or await ref_close(key, hit[0]) != hit[1]
            ):
                hit = None
            if hit is None:
                found = await find(key, res_seconds, bars, s)
                if found is None:
                    continue  # the store does not reach both sides yet
                for a in found:
                    if a.end - a.start == 1:
                        log.warning("fixing %s @%s: one bar divided by the %g:1 split",
                                    "/".join(key), _stamp(a.start), s.ratio)
                    else:
                        log.warning(
                            "adjusting %s for split %g:1 from %s to %s", "/".join(key), s.ratio,
                            "the start" if not a.start else _stamp(a.start), _stamp(a.end),
                        )
                hit = (found, await ref_close(key, found), oldest)
                memo[(key, s.ts)] = hit
            out += hit[0]
        return out

    async def rebuild(
        key: CandleKey, res_seconds: int, bar: Candle, before: Candle | None,
        listed: list[Split], allow_threshold: bool,
    ) -> Candle:
        finer = _REBUILD_FROM.get(key[2])
        t = _ts(bar)
        if finer is None or t + res_seconds > now():
            return bar
        memo = rebuilt.get((key, t))
        if memo is not None:
            return memo
        fkey = (key[0], key[1], finer.value, key[3])
        try:
            parts = await fetch_finer(fkey, finer.value, t, t + res_seconds - 1)
        except Exception as e:  # noqa: BLE001 - the clamp is a fine fallback
            log.info("split-day rebuild of %s @%d failed: %s", "/".join(key), t, e)
            return bar
        if not parts or abs(parts[-1].close / bar.close - 1) > _REBUILD_CLOSE_TOL:
            return bar
        # The hours normally arrive repaired (they come back through this hook),
        # but a pass-through window has no stored hour before its first bar to
        # judge it against; the coarse bar's predecessor closes at the same price.
        parts, _ = repair_stale_prints(
            parts, listed, res_seconds=finer.seconds, prev=before,
            allow_threshold=allow_threshold,
        )
        out = replace(
            bar,
            open=parts[0].open,
            high=max(p.high for p in parts),
            low=min(p.low for p in parts),
        )
        # Hours still at the old price (a series whose split could not be
        # placed) would put the stale print straight back: keep the clamp.
        if out.high > bar.high * _REBUILD_MAX_STRETCH or out.low * _REBUILD_MAX_STRETCH < bar.low:
            log.info("split-day rebuild of %s @%d stretched the bar; kept the clamp",
                     "/".join(key), t)
            return bar
        rebuilt[(key, t)] = out
        return out

    async def hook(key: CandleKey, res_seconds: int, bars: list[Candle]) -> list[Candle]:
        listed = await listed_splits(key[1])
        adj = await adjustments(key, res_seconds, bars, listed) if listed else []
        bars = adjust_for_splits(bars, adj)
        prev = await cache.bar_before(key, _ts(bars[0])) if needs_prev(bars) else None
        if prev is not None:
            prev = adjust_for_splits([prev], adj)[0]
        if not suspect_indices(bars, prev):
            return bars
        allow_threshold = key[0] not in NO_THRESHOLD_BROKERS
        out, repairs = repair_stale_prints(
            bars, listed, res_seconds=res_seconds, prev=prev, allow_threshold=allow_threshold,
        )
        for r in repairs:
            before = bars[r.index - 1] if r.index > 0 else prev
            out[r.index] = await rebuild(
                key, res_seconds, r.new, before, listed, allow_threshold
            )
            t = _ts(r.old)
            if (key, t) not in logged:
                logged.add((key, t))
                how = f"split {r.ratio:g}:1" if r.ratio else "threshold"
                log.warning(
                    "repaired stale print %s @%s (%s): open %g -> %g, high %g -> %g, low %g -> %g",
                    "/".join(key),
                    datetime.fromtimestamp(t, tz=timezone.utc).strftime("%Y-%m-%d %H:%M"),
                    how, r.old.open, out[r.index].open, r.old.high, out[r.index].high,
                    r.old.low, out[r.index].low,
                )
        return out

    return hook


def install(cache: CandleCache) -> None:
    """Wire the hook to the live brokers and Yahoo's split list, and give
    pattern search (which reads the store directly) the same split list. It
    only peeks: a pattern load must not wait on Yahoo, and the chart that
    shows a split has already fetched it (markers, or this hook)."""
    from chartkar.brokers.yahoo_splits import SPLITS
    from chartkar.core.pattern_series import PATTERN_SERIES

    PATTERN_SERIES.set_splits_lookup(lambda epic: SPLITS.peek(epic) or [])

    from . import deps

    async def fetch_finer(fkey: CandleKey, resolution: str, start_ts: int, end_ts: int):
        broker_id, epic, _, side = fkey
        broker = deps.get_data(broker_id)
        res = Resolution(resolution)

        async def fetch_range(s, e):
            return await deps.guarded(
                broker_id, lambda: broker.get_candles(epic, res, s, e, side), "data fetch"
            )

        # max_fill_chunks=1: a split years back must not backfill years of hourly
        # bars just to rebuild one day; this serves the window pass-through.
        return await cache.window(
            fkey, res.seconds,
            datetime.fromtimestamp(start_ts, tz=timezone.utc),
            datetime.fromtimestamp(end_ts, tz=timezone.utc),
            fetch_range, budget_s=5.0, max_fill_chunks=1,
        )

    cache.set_repair(make_repair_hook(cache, SPLITS, fetch_finer))
