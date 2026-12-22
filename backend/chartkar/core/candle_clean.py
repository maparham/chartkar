"""Repair stale pre-split prints in candle series.

On a split day some brokers back-adjust the whole history but stamp the first
post-split bar's open with the last PRE-split price. Capital.com's BKNG bar for
2026-04-06 (25:1 split) reads O 4187.5 H 4187.5 L 166.3 C 176.1: one number 25x
off stretches the price axis and hands a backtest a fake 4187 print.

The bad value always sits in the OPEN (and, pulled along by it, the high for a
forward split or the low for a reverse one). A real gap looks different: the
price stays where it opened, so the open agrees with its own close. A stale
print disagrees with BOTH the previous close and its own close.

Two ways to call a bar stale:

- Split-confirmed: a listed split within a day of the bar, and open / previous
  close within 2% of the split ratio (the stale open is exactly the adjusted
  previous close times the ratio; BKNG is 25.000). Without a previous bar (a
  window starting on the bad bar) open / own close must sit within 15% of the
  ratio instead, because the close carries a day of real movement.
- Threshold (no split list needed): open 3x or more away from both the previous
  close and its own close, while those two agree within 1.5x. That describes
  a single stale print and not a gap; only a 3x gap that fully reverses inside
  one bar would match, which liquid markets do not do.

Pure: no I/O. The cache hook (api/candle_repair.py) supplies the split list,
the previous bar and the intraday rebuild; pattern search (pattern_series.py)
reads the store into numpy and uses repair_stale_arrays.
"""

from __future__ import annotations

import math
from collections.abc import Sequence
from dataclasses import dataclass, replace
from datetime import datetime, timezone

import numpy as np

from chartkar.core.models import Candle

# Crypto venues: a 3x bar there can be real, so only a listed split repairs.
NO_THRESHOLD_BROKERS = frozenset({"nobitex"})

# Loose gate for "worth a closer look" (and worth a split-list lookup).
_SUSPECT_JUMP = 1.4  # open vs previous close
_SUSPECT_OWN = 1.25  # open vs own close
# Split confirmation tolerances.
_RATIO_TOL_PREV = 0.02
_RATIO_TOL_OWN = 0.15
_SPLIT_SLACK_S = 86_400  # IG daily bars open the evening before; Yahoo stamps 09:30 ET
# Threshold rule.
_THRESHOLD = 3.0
_AGREE = 1.5


@dataclass(frozen=True, slots=True)
class Split:
    """One split event. `ratio` is new shares per old share: 25.0 for a 25:1
    split, 0.1 for a 1:10 reverse split."""

    ts: int  # unix seconds
    ratio: float


@dataclass(frozen=True, slots=True)
class Repair:
    index: int
    ratio: float | None  # the confirming split's ratio; None for the threshold rule
    old: Candle
    new: Candle


def _off(ratio: float, limit: float) -> bool:
    return ratio > limit or ratio * limit < 1.0


def _own_odd(bar: Candle) -> bool:
    return bar.close > 0 and _off(bar.open / bar.close, _SUSPECT_OWN)


def needs_prev(bars: Sequence[Candle]) -> bool:
    """Whether the FIRST bar looks stale enough that the caller should fetch the
    bar before it (a window can start exactly on the bad bar)."""
    return bool(bars) and _own_odd(bars[0])


def suspect_indices(bars: Sequence[Candle], prev: Candle | None = None) -> list[int]:
    """Indices whose open disagrees with both the previous close and its own
    close by the loose gate. Cheap, one pass; empty for almost every series."""
    out: list[int] = []
    p = prev.close if prev is not None else None
    for i, b in enumerate(bars):
        o, c = b.open, b.close
        if c > 0 and _off(o / c, _SUSPECT_OWN):
            if p is None or (p > 0 and _off(o / p, _SUSPECT_JUMP)):
                out.append(i)
        p = c
    return out


def _confirming_split(
    bar: Candle, p: float | None, splits: Sequence[Split], res_seconds: int
) -> Split | None:
    t = int(bar.time.timestamp())
    for s in splits:
        if not (t - _SPLIT_SLACK_S <= s.ts < t + res_seconds + _SPLIT_SLACK_S):
            continue
        if p is not None:
            if p > 0 and abs(bar.open / p / s.ratio - 1) <= _RATIO_TOL_PREV:
                return s
        elif abs(bar.open / bar.close / s.ratio - 1) <= _RATIO_TOL_OWN:
            return s
    return None


def _threshold_stale(bar: Candle, p: float | None) -> bool:
    if p is None or p <= 0:
        return False
    o, c = bar.open, bar.close
    up = o / p >= _THRESHOLD and o / c >= _THRESHOLD
    down = o / p <= 1 / _THRESHOLD and o / c <= 1 / _THRESHOLD
    return (up or down) and not _off(c / p, _AGREE)


def _repaired(bar: Candle, ref: float) -> Candle:
    """Replace the stale open with `ref` (the adjusted previous close), kept
    inside the part of the bar that is still real, and rebuild the extreme the
    stale print had dragged along. The true intraday extreme is lost; the cache
    hook rebuilds it from finer bars where it can."""
    if bar.open > bar.close:  # stale print above: forward split, the low is real
        o = max(ref, bar.low)
        return replace(bar, open=o, high=max(o, bar.close))
    o = min(ref, bar.high)  # stale print below: reverse split, the high is real
    return replace(bar, open=o, low=min(o, bar.close))


def repair_stale_prints(
    bars: Sequence[Candle],
    splits: Sequence[Split],
    *,
    res_seconds: int,
    prev: Candle | None = None,
    allow_threshold: bool = True,
) -> tuple[list[Candle], list[Repair]]:
    """Return (bars with stale prints repaired, the repairs made). `prev` is
    the closed bar before bars[0], when the caller has it."""
    out = list(bars)
    repairs: list[Repair] = []
    for i in suspect_indices(bars, prev):
        bar = bars[i]
        before = bars[i - 1] if i > 0 else prev
        p = before.close if before is not None else None
        split = _confirming_split(bar, p, splits, res_seconds)
        if split is not None:
            ref = p if p is not None else bar.open / split.ratio
        elif allow_threshold and _threshold_stale(bar, p):
            ref = p  # type: ignore[assignment]  # _threshold_stale needs p
        else:
            continue
        new = _repaired(bar, ref)
        out[i] = new
        repairs.append(Repair(i, split.ratio if split else None, bar, new))
    return out, repairs


def _candle(ts: int, row: np.ndarray) -> Candle:
    return Candle(
        time=datetime.fromtimestamp(int(ts), tz=timezone.utc),
        open=float(row[0]), high=float(row[1]), low=float(row[2]), close=float(row[3]),
        volume=0.0,
    )


def repair_stale_arrays(
    ts: np.ndarray,
    ohlc: np.ndarray,
    splits: Sequence[Split],
    *,
    res_seconds: int,
    prev_close: float | None = None,
    allow_threshold: bool = True,
) -> int:
    """repair_stale_prints on raw (ts, [open, high, low, close]) arrays, in
    place; returns how many bars it repaired. The loose gate is vectorized, so
    a clean million-bar series costs a few array ops; only the rare suspect
    bars go through the Candle logic, which keeps the two forms identical."""
    if len(ts) == 0:
        return 0
    o, c = ohlc[:, 0], ohlc[:, 3]
    prev = np.empty_like(c)
    prev[1:] = c[:-1]
    prev[0] = np.nan if prev_close is None else prev_close
    with np.errstate(divide="ignore", invalid="ignore"):
        own = o / c
        jump = o / prev
        suspect = (c > 0) & ((own > _SUSPECT_OWN) | (own * _SUSPECT_OWN < 1)) & (
            np.isnan(prev) | ((prev > 0) & ((jump > _SUSPECT_JUMP) | (jump * _SUSPECT_JUMP < 1)))
        )
    repaired = 0
    for i in np.flatnonzero(suspect):
        bar = _candle(ts[i], ohlc[i])
        p = None if np.isnan(prev[i]) else float(prev[i])
        before = None if p is None else replace(bar, open=p, high=p, low=p, close=p)
        (new,), repairs = repair_stale_prints(
            [bar], splits, res_seconds=res_seconds, prev=before, allow_threshold=allow_threshold
        )
        if repairs:
            ohlc[i, 0], ohlc[i, 1], ohlc[i, 2] = new.open, new.high, new.low
            repaired += 1
    return repaired


# ---------------------------------------------------------------------------
# Split adjustment of unadjusted history.
#
# Some brokers never back-adjust for a split, and our store keeps whatever bars
# it got before the split even when the broker does adjust later. Capital's
# SNDK (8:1 on 2026-11-20) reads 746 on the 19th and 80 on the 20th. The fix
# is the usual one: divide every price before the split by the ratio (and
# multiply volume by it), so the series is continuous at today's prices.
#
# The split list alone does not say whether a series needs it: a broker that
# already adjusted would be divided twice. So the bars decide. Near the split
# date, find the close-to-close step that comes nearest the ratio; when it is
# nearer the ratio than to no move at all (and within _ADJ_TOL of it), the
# bars before that step are unadjusted. A real one-bar move as large as the
# square root of the ratio (2.8x for 8:1) is what it would take to fool it.
#
# Ratios near 1 (Yahoo lists stock dividends as 1.05 "splits", and 5:4 is a
# 25% step) are left alone: an ordinary day's move could match them, and the
# cliff they would leave on an unadjusted chart is small anyway.
#
# The unadjusted run can also start somewhere: when a broker adjusts after
# the fact, bars backfilled later below the old ones come in adjusted. Going
# back from the split, the last step UP by the ratio is where the store
# switches from adjusted to unadjusted bars, and nothing older is divided.

ADJ_RANGE_S = 10 * 86_400  # wide enough for a WEEK bar on each side
_ADJ_TOL = 1.6
MIN_ADJ_RATIO = 1.4


@dataclass(frozen=True, slots=True)
class Adjustment:
    """Divide bars with start <= ts < end by `ratio`. start 0: no lower edge."""

    start: int
    end: int
    ratio: float


def adjustable(ratio: float) -> bool:
    return ratio > 0 and _off(ratio, MIN_ADJ_RATIO)


def ratio_step(older_close: float, newer_close: float, ratio: float) -> bool:
    """Whether older -> newer is a one-bar move by `ratio` (older / newer):
    nearer the ratio than to no move, and within _ADJ_TOL of it."""
    if older_close <= 0 or newer_close <= 0:
        return False
    step = math.log(older_close / newer_close)
    miss = abs(step - math.log(ratio))
    return miss < abs(step) and miss <= math.log(_ADJ_TOL)


def adj_range(res_seconds: int) -> int:
    """How far on each side of a split to look. One whole bar more than
    ADJ_RANGE_S, since a bar is stamped at its open: a WEEK bar that ends
    days before the split opens more than a week before it."""
    return ADJ_RANGE_S + max(res_seconds, 0)


def split_boundary(
    bars: Sequence[Candle], split: Split, res_seconds: int = 86_400
) -> int | None:
    """Where an unadjusted series jumps at `split`. `bars` are ascending and
    should cover adj_range(res_seconds) on each side of the split.

    Returns the timestamp of the first bar at post-split prices when the bars
    before it need dividing by the ratio. A jump that matches is enough on its
    own: Capital's SNDK hours start on the split day itself, with a 00:00 bar
    at the old price and the next one at the new price. Otherwise 0 when the
    bars reach both sides of the split and never jump (already adjusted), and
    None when they do not, so no answer is possible yet."""
    if not adjustable(split.ratio):
        return 0
    span = adj_range(res_seconds)
    lo, hi = split.ts - span, split.ts + span
    near = [b for b in bars if lo <= int(b.time.timestamp()) <= hi]
    stamps = [int(b.time.timestamp()) for b in near]
    # A bar that ends a day or more before the split (IG daily bars open the
    # evening before, so "a day" and not "the split itself").
    both_sides = any(t + res_seconds <= split.ts - 86_400 for t in stamps) and any(
        t >= split.ts for t in stamps
    )
    want = math.log(split.ratio)
    best: tuple[float, int] | None = None
    for k in range(1, len(near)):
        a, b = near[k - 1], near[k]
        if not ratio_step(a.close, b.close, split.ratio) or _lone(near, k, split.ratio):
            continue
        miss = abs(math.log(a.close / b.close) - want)
        if best is None or miss < best[0]:
            best = (miss, int(b.time.timestamp()))
    if best:
        return best[1]
    return 0 if both_sides else None


def _lone(near: Sequence[Candle], k: int, ratio: float) -> bool:
    """Whether near[k] alone sits at the split ratio and the next bar comes
    straight back: one bad bar in history the broker had already adjusted."""
    return k + 1 < len(near) and ratio_step(near[k + 1].close, near[k].close, ratio)


def lone_prints(bars: Sequence[Candle], split: Split, res_seconds: int = 86_400) -> list[int]:
    """Timestamps of single bars near `split` that a broker divided by the
    ratio on their own (Capital's NVDA on 2024-06-10 reads 12.15 between
    120.82 and 121.00). Multiplying them back is Adjustment(t, t + 1, 1 / ratio)."""
    if not adjustable(split.ratio):
        return []
    span = adj_range(res_seconds)
    near = [b for b in bars if split.ts - span <= int(b.time.timestamp()) <= split.ts + span]
    return [
        int(near[k].time.timestamp())
        for k in range(1, len(near))
        if ratio_step(near[k - 1].close, near[k].close, split.ratio) and _lone(near, k, split.ratio)
    ]


def unadjusted_start(ts: np.ndarray, close: np.ndarray, end: int, ratio: float) -> int:
    """Where the unadjusted run that ends at `end` begins: the newer bar of
    the last step UP by `ratio` before `end` (adjusted bars below it,
    unadjusted above), or 0 when the run reaches the oldest bar."""
    k = int(np.searchsorted(ts, end, side="left"))
    if k < 2:
        return 0
    older, newer = close[: k - 1], close[1:k]
    with np.errstate(divide="ignore", invalid="ignore"):
        up = newer / older
    band = (up >= ratio / _ADJ_TOL) & (up <= ratio * _ADJ_TOL)
    for i in np.flatnonzero(band)[::-1]:
        if ratio_step(float(newer[i]), float(older[i]), ratio):
            return int(ts[i + 1])
    return 0


def adjust_for_splits(bars: Sequence[Candle], adjustments: Sequence[Adjustment]) -> list[Candle]:
    """Divide each bar's prices by the ratio of every adjustment whose range
    holds it, and multiply its volume by the same."""
    if not adjustments:
        return list(bars)
    out: list[Candle] = []
    for bar in bars:
        t = int(bar.time.timestamp())
        f = 1.0
        for a in adjustments:
            if a.start <= t < a.end:
                f *= a.ratio
        if f == 1.0:
            out.append(bar)
        else:
            out.append(replace(
                bar, open=bar.open / f, high=bar.high / f, low=bar.low / f,
                close=bar.close / f, volume=bar.volume * f,
            ))
    return out


def adjust_arrays(
    ts: np.ndarray, ohlc: np.ndarray, splits: Sequence[Split], res_seconds: int = 86_400
) -> list[Adjustment]:
    """The same adjustment on raw (ts, [open, high, low, close]) arrays, in
    place, with each range found from the arrays themselves. Returns the
    adjustments applied."""
    applied: list[Adjustment] = []
    for s in splits:
        span = adj_range(res_seconds)
        i, j = np.searchsorted(ts, [s.ts - span, s.ts + span], side="left")
        near = [_candle(ts[k], ohlc[k]) for k in range(i, min(j + 1, len(ts)))]
        b = split_boundary(near, s, res_seconds)
        found = [Adjustment(t, t + 1, 1 / s.ratio) for t in lone_prints(near, s, res_seconds)]
        if b:
            found.append(Adjustment(unadjusted_start(ts, ohlc[:, 3], b, s.ratio), b, s.ratio))
        for a in found:
            ohlc[(ts >= a.start) & (ts < a.end)] /= a.ratio
        applied += found
    return applied
