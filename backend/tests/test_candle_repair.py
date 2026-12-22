# backend/tests/test_candle_repair.py
from __future__ import annotations

import asyncio
from dataclasses import replace
from datetime import datetime, timezone

from chartkar.api.candle_repair import make_repair_hook
from chartkar.core.candle_cache import CandleCache
from chartkar.core.candle_clean import Split
from chartkar.core.models import Candle

DAY = 86_400
T_APR2 = 1775088000
T_APR6 = 1775433600
T_APR7 = 1775520000
KEY = ("capital", "BKNG", "DAY", "mid")
BKNG_SPLIT = Split(ts=1775482200, ratio=25.0)
NOW = T_APR7 + 10 * DAY


def _bar(ts: int, o: float, h: float, l: float, c: float, v: float = 1.0) -> Candle:
    return Candle(
        time=datetime.fromtimestamp(ts, tz=timezone.utc),
        open=o, high=h, low=l, close=c, volume=v,
    )


def _days() -> list[Candle]:
    return [
        _bar(T_APR2, 165.6, 168.12, 162.405, 167.5),
        _bar(T_APR6, 4187.5, 4187.5, 166.295, 176.12, 22839.0),
        _bar(T_APR7, 177.6, 180.25, 169.835, 177.375),
    ]


def _hours() -> list[Candle]:
    # The split day's hourly bars, already repaired (they come back through the
    # cache, whose hook fixes the 00:00 stale print on HOUR too).
    return [
        _bar(T_APR6, 167.5, 167.5, 167.495, 167.495),
        _bar(T_APR6 + 13 * 3600, 167.525, 172.64, 166.295, 170.715),
        _bar(T_APR6 + 18 * 3600, 175.435, 176.825, 175.04, 176.22),
        _bar(T_APR6 + 23 * 3600, 176.52, 176.58, 176.12, 176.12),
    ]


class FakeSplits:
    def __init__(self, splits: list[Split]):
        self._splits = splits
        self.calls: list[str] = []

    async def get(self, epic: str) -> list[Split]:
        self.calls.append(epic)
        return self._splits


class FakeFiner:
    def __init__(self, bars: list[Candle] | None = None, error: Exception | None = None):
        self._bars = bars or []
        self._error = error
        self.calls: list[tuple[tuple, str, int, int]] = []

    async def __call__(self, key, resolution, start_ts, end_ts):
        self.calls.append((key, resolution, start_ts, end_ts))
        if self._error:
            raise self._error
        return [b for b in self._bars if start_ts <= int(b.time.timestamp()) <= end_ts]


def _hook(tmp_path, splits=(BKNG_SPLIT,), finer=None, now=NOW):
    cache = CandleCache(str(tmp_path / "c.db"))
    fs = FakeSplits(list(splits))
    ff = finer if finer is not None else FakeFiner(_hours())
    return cache, fs, ff, make_repair_hook(cache, fs, ff, now=lambda: now)


def test_day_bar_rebuilt_from_hourly(tmp_path):
    _, fs, ff, hook = _hook(tmp_path)
    out = asyncio.run(hook(KEY, DAY, _days()))
    b = out[1]
    assert (b.open, b.high, b.low, b.close, b.volume) == (167.5, 176.825, 166.295, 176.12, 22839.0)
    assert fs.calls == ["BKNG"]
    assert ff.calls == [(("capital", "BKNG", "HOUR", "mid"), "HOUR", T_APR6, T_APR6 + DAY - 1)]


def test_rebuild_is_memoized(tmp_path):
    _, _, ff, hook = _hook(tmp_path)
    asyncio.run(hook(KEY, DAY, _days()))
    asyncio.run(hook(KEY, DAY, _days()))
    assert len(ff.calls) == 1


def test_rebuild_failure_keeps_the_clamp(tmp_path):
    _, _, _, hook = _hook(tmp_path, finer=FakeFiner(error=RuntimeError("down")))
    b = asyncio.run(hook(KEY, DAY, _days()))[1]
    assert (b.open, b.high, b.low) == (167.5, 176.12, 166.295)


def test_rebuild_that_disagrees_with_the_bar_keeps_the_clamp(tmp_path):
    wrong = [_bar(T_APR6 + 3600, 90, 95, 85, 91)]
    _, _, _, hook = _hook(tmp_path, finer=FakeFiner(wrong))
    b = asyncio.run(hook(KEY, DAY, _days()))[1]
    assert (b.open, b.high) == (167.5, 176.12)


def test_forming_bar_is_clamped_not_rebuilt(tmp_path):
    _, _, ff, hook = _hook(tmp_path, now=T_APR6 + 3600)
    b = asyncio.run(hook(KEY, DAY, _days()[:2]))[1]
    assert (b.open, b.high) == (167.5, 176.12)
    assert ff.calls == []


def test_hour_bars_are_repaired_but_never_rebuilt(tmp_path):
    _, _, ff, hook = _hook(tmp_path)
    hkey = ("capital", "BKNG", "HOUR", "mid")
    bars = [
        _bar(T_APR2 + 19 * 3600, 167.6, 167.7, 167.4, 167.5),
        _bar(T_APR6, 4187.5, 4187.5, 167.495, 167.495),
    ]
    out = asyncio.run(hook(hkey, 3600, bars))
    assert (out[1].open, out[1].high) == (167.5, 167.5)
    assert ff.calls == []


def test_window_starting_on_the_stale_bar_reads_the_previous_bar(tmp_path):
    cache, _, _, hook = _hook(tmp_path, splits=())
    cache._store_closed(KEY, _days()[:1], cutoff_ts=NOW)
    out = asyncio.run(hook(KEY, DAY, _days()[1:]))
    assert out[0].open == 167.5  # threshold rule, prev close from the store


def test_clean_series_comes_back_unchanged(tmp_path):
    _, _, _, hook = _hook(tmp_path)
    clean = [_days()[0], _days()[2]]
    assert asyncio.run(hook(KEY, DAY, clean)) == clean


SNDK_KEY = ("capital-live", "SNDK", "DAY", "bid")
SNDK_SPLIT = Split(ts=1795185000, ratio=8.0)
T_NOV19, T_NOV20, T_NOV23 = 1795046400, 1795132800, 1795392000


def _sndk_days() -> list[Candle]:
    return [
        _bar(1794960000, 836.39, 844.38, 753.6, 781.76, 100.0),
        _bar(T_NOV19, 781.76, 845.88, 742.04, 746.32, 100.0),
        _bar(T_NOV20, 746.48, 749.3, 78.22, 80.56, 100.0),
        _bar(T_NOV23, 83.51, 100.4, 81.22, 87.92, 100.0),
    ]


def _sndk_hook(tmp_path):
    return _hook(tmp_path, splits=(SNDK_SPLIT,), finer=FakeFiner([]),
                 now=T_NOV23 + 30 * DAY)


def test_unadjusted_history_is_scaled_down(tmp_path):
    _, _, _, hook = _sndk_hook(tmp_path)
    out = asyncio.run(hook(SNDK_KEY, DAY, _sndk_days()))
    assert out[1].close == 746.32 / 8 and out[1].volume == 800.0
    # The split day's stale open is then repaired against the scaled close.
    assert out[2].open == 746.32 / 8 and out[2].close == 80.56
    assert out[3] == _sndk_days()[3]


def test_window_before_the_split_is_scaled_from_the_store(tmp_path):
    cache, _, _, hook = _sndk_hook(tmp_path)
    cache._store_closed(SNDK_KEY, _sndk_days(), cutoff_ts=T_NOV23 + 30 * DAY)
    out = asyncio.run(hook(SNDK_KEY, DAY, _sndk_days()[:2]))
    assert [b.close for b in out] == [781.76 / 8, 746.32 / 8]


def test_window_before_the_split_stays_raw_until_the_store_has_both_sides(tmp_path):
    _, _, _, hook = _sndk_hook(tmp_path)
    pre = _sndk_days()[:2]
    assert asyncio.run(hook(SNDK_KEY, DAY, pre)) == pre


def test_window_after_the_split_never_reads_the_store(tmp_path):
    cache, _, _, hook = _sndk_hook(tmp_path)
    later = [_bar(T_NOV23 + 20 * DAY, 90, 91, 89, 90)]

    async def boom(*a):
        raise AssertionError("store read")

    cache.bars_between = boom  # type: ignore[method-assign]
    assert asyncio.run(hook(SNDK_KEY, DAY, later)) == later


def test_crypto_brokers_skip_the_threshold_rule(tmp_path):
    _, _, _, hook = _hook(tmp_path, splits=())
    key = ("nobitex", "BTCIRT", "DAY", "mid")
    out = asyncio.run(hook(key, DAY, _days()))
    assert out[1].open == 4187.5


def test_rebuild_repairs_a_raw_stale_hour_it_is_handed(tmp_path):
    raw = [_bar(T_APR6, 4187.5, 4187.5, 167.495, 167.495)] + _hours()[1:]
    _, _, _, hook = _hook(tmp_path, splits=(), finer=FakeFiner(raw))
    b = asyncio.run(hook(KEY, DAY, _days()))[1]
    assert (b.open, b.high, b.low) == (167.5, 176.825, 166.295)


def test_rebuild_from_unadjusted_hours_keeps_the_clamp(tmp_path):
    # Hours still at the old price must not put the 749 high back.
    hours = [
        _bar(T_NOV20, 746.48, 749.3, 733.21, 734.77),
        _bar(T_NOV20 + 15 * 3600, 88.52, 89.16, 79.48, 80.56),
    ]
    _, _, _, hook = _hook(tmp_path, splits=(SNDK_SPLIT,), finer=FakeFiner(hours),
                          now=T_NOV23 + 30 * DAY)
    out = asyncio.run(hook(SNDK_KEY, DAY, _sndk_days()))
    assert out[2].high == 746.32 / 8


def test_memo_rechecks_when_the_broker_rewrites_the_history(tmp_path):
    cache, _, _, hook = _sndk_hook(tmp_path)
    cut = T_NOV23 + 30 * DAY
    cache._store_closed(SNDK_KEY, _sndk_days(), cutoff_ts=cut)
    pre = _sndk_days()[:2]
    assert [b.close for b in asyncio.run(hook(SNDK_KEY, DAY, pre))] == [781.76 / 8, 746.32 / 8]
    # Capital adjusts later and a refetch overwrites the stored bars.
    adjusted = [replace(b, open=b.open / 8, high=b.high / 8, low=b.low / 8, close=b.close / 8)
                for b in _sndk_days()[:2]]
    cache._store_closed(SNDK_KEY, adjusted, cutoff_ts=cut)
    assert asyncio.run(hook(SNDK_KEY, DAY, adjusted)) == adjusted


def test_adjusted_backfill_below_the_unadjusted_run_is_left_alone(tmp_path):
    cache, _, _, hook = _sndk_hook(tmp_path)
    older = [_bar(1794960000 - 2 * DAY, 97.0, 98.0, 96.0, 97.5, 100.0),
             _bar(1794960000 - DAY, 97.5, 98.0, 96.0, 97.0, 100.0)]
    cache._store_closed(SNDK_KEY, older + _sndk_days(), cutoff_ts=T_NOV23 + 30 * DAY)
    out = asyncio.run(hook(SNDK_KEY, DAY, older + _sndk_days()[:2]))
    assert [b.close for b in out] == [97.5, 97.0, 781.76 / 8, 746.32 / 8]
