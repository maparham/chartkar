# backend/tests/test_candle_clean.py
from __future__ import annotations

from dataclasses import replace
from datetime import datetime, timezone

import pytest

import numpy as np

from chartkar.core.candle_clean import (
    Adjustment,
    Split,
    adjust_arrays,
    adjust_for_splits,
    lone_prints,
    unadjusted_start,
    needs_prev,
    repair_stale_prints,
    split_boundary,
    suspect_indices,
)
from chartkar.core.models import Candle

DAY = 86_400
# Real Capital.com BKNG daily bars around the 2026-04-06 25:1 split.
T_APR2 = 1775088000
T_APR6 = 1775433600
T_APR7 = 1775520000
BKNG_SPLIT = Split(ts=1775482200, ratio=25.0)  # 2026-04-06 09:30 America/New_York


def _bar(ts: int, o: float, h: float, l: float, c: float, v: float = 1.0) -> Candle:
    return Candle(
        time=datetime.fromtimestamp(ts, tz=timezone.utc),
        open=o, high=h, low=l, close=c, volume=v,
    )


def _bkng_days() -> list[Candle]:
    return [
        _bar(T_APR2, 165.6, 168.12, 162.405, 167.5),
        _bar(T_APR6, 4187.5, 4187.5, 166.295, 176.12, 22839.0),
        _bar(T_APR7, 177.6, 180.25, 169.835, 177.375),
    ]


def test_confirmed_split_repairs_stale_open_and_high():
    bars, repairs = repair_stale_prints(_bkng_days(), [BKNG_SPLIT], res_seconds=DAY)
    fixed = bars[1]
    assert (fixed.open, fixed.high, fixed.low, fixed.close) == (167.5, 176.12, 166.295, 176.12)
    assert fixed.volume == 22839.0
    assert [r.index for r in repairs] == [1]
    assert repairs[0].ratio == 25.0
    # Neighbours untouched.
    assert bars[0] == _bkng_days()[0] and bars[2] == _bkng_days()[2]


def test_threshold_repairs_the_same_bar_without_a_split_list():
    bars, repairs = repair_stale_prints(_bkng_days(), [], res_seconds=DAY)
    assert bars[1].open == 167.5 and bars[1].high == 176.12
    assert repairs[0].ratio is None


def test_threshold_can_be_disabled():
    bars, repairs = repair_stale_prints(
        _bkng_days(), [], res_seconds=DAY, allow_threshold=False
    )
    assert repairs == [] and bars[1].open == 4187.5


def test_real_gap_that_holds_is_untouched():
    # 3.2x gap up that stays up: the open agrees with its own close.
    bars = [_bar(0, 99, 101, 98, 100), _bar(DAY, 320, 330, 300, 310)]
    out, repairs = repair_stale_prints(bars, [], res_seconds=DAY)
    assert repairs == [] and out == bars


def test_listed_split_with_mismatched_ratio_does_not_fire():
    # A 2:1 split listed on the day, but the bar is BKNG's 25x print: the split
    # ratio test fails, and with the threshold off nothing else may repair it.
    out, repairs = repair_stale_prints(
        _bkng_days(), [Split(ts=BKNG_SPLIT.ts, ratio=2.0)], res_seconds=DAY,
        allow_threshold=False,
    )
    assert repairs == [] and out[1].open == 4187.5


def test_split_far_from_the_bar_does_not_confirm():
    far = Split(ts=BKNG_SPLIT.ts + 30 * DAY, ratio=25.0)
    _, repairs = repair_stale_prints(
        _bkng_days(), [far], res_seconds=DAY, allow_threshold=False
    )
    assert repairs == []


def test_small_split_below_threshold_needs_the_split_list():
    # 2:1 split: stale open 200 vs adjusted prev close 100, close 104.
    bars = [_bar(0, 99, 101, 98, 100), _bar(DAY, 200, 200, 99, 104)]
    split = Split(ts=DAY + 13 * 3600, ratio=2.0)
    _, none = repair_stale_prints(bars, [], res_seconds=DAY)
    assert none == []  # 2x is under the 3x threshold
    out, repairs = repair_stale_prints(bars, [split], res_seconds=DAY)
    assert repairs[0].ratio == 2.0
    assert (out[1].open, out[1].high, out[1].low) == (100, 104, 99)


def test_split_with_gap_clamps_open_into_the_bars_range():
    # 2:1 split plus a real 10% gap: prev 100 adjusted, day trades 108..112.
    bars = [_bar(0, 99, 101, 98, 100), _bar(DAY, 200, 200, 108, 112)]
    out, _ = repair_stale_prints(bars, [Split(ts=DAY, ratio=2.0)], res_seconds=DAY)
    assert out[1].open == 108  # not 100, which would sit below the low
    assert out[1].high == 112 and out[1].low == 108


def test_reverse_split_repairs_stale_low():
    # 1:10 reverse split: adjusted prev close 50, stale open 5 (old price).
    bars = [_bar(0, 49, 51, 48, 50), _bar(DAY, 5, 53, 5, 52)]
    out, repairs = repair_stale_prints(bars, [Split(ts=DAY, ratio=0.1)], res_seconds=DAY)
    assert repairs[0].ratio == 0.1
    assert (out[1].open, out[1].high, out[1].low, out[1].close) == (50, 53, 50, 52)


def test_first_bar_uses_prev_when_given():
    days = _bkng_days()[1:]  # window starts on the stale bar
    out, repairs = repair_stale_prints(days, [], res_seconds=DAY, prev=_bkng_days()[0])
    assert [r.index for r in repairs] == [0]
    assert out[0].open == 167.5


def test_first_bar_without_prev_confirms_from_split_and_own_close():
    days = _bkng_days()[1:]
    out, repairs = repair_stale_prints(days, [BKNG_SPLIT], res_seconds=DAY)
    assert [r.index for r in repairs] == [0]
    assert out[0].open == 167.5  # 4187.5 / 25


def test_first_bar_without_prev_or_split_is_left_alone():
    days = _bkng_days()[1:]
    out, repairs = repair_stale_prints(days, [], res_seconds=DAY)
    assert repairs == [] and out[0].open == 4187.5


def test_suspects_and_needs_prev():
    assert suspect_indices(_bkng_days()) == [1]
    assert suspect_indices([_bar(0, 99, 101, 98, 100), _bar(DAY, 320, 330, 300, 310)]) == []
    assert needs_prev(_bkng_days()[1:]) is True
    assert needs_prev(_bkng_days()) is False
    assert needs_prev([]) is False


@pytest.mark.parametrize("bars", [[], [_bar(0, 1, 1, 1, 1)]])
def test_degenerate_inputs(bars):
    out, repairs = repair_stale_prints(bars, [], res_seconds=DAY)
    assert out == bars and repairs == []


# --- array form (pattern search reads the store into numpy) -----------------


def _arrays(bars):
    import numpy as np

    ts = np.array([int(b.time.timestamp()) for b in bars], dtype=np.int64)
    ohlc = np.array([[b.open, b.high, b.low, b.close] for b in bars], dtype=np.float64)
    return ts, ohlc


def test_array_repair_matches_the_candle_repair():
    from chartkar.core.candle_clean import repair_stale_arrays

    ts, ohlc = _arrays(_bkng_days())
    n = repair_stale_arrays(ts, ohlc, [BKNG_SPLIT], res_seconds=DAY)
    assert n == 1
    assert ohlc[1].tolist() == [167.5, 176.12, 166.295, 176.12]
    assert ohlc[0].tolist() == [165.6, 168.12, 162.405, 167.5]


def test_array_repair_uses_prev_close_for_the_first_bar():
    from chartkar.core.candle_clean import repair_stale_arrays

    ts, ohlc = _arrays(_bkng_days()[1:])
    assert repair_stale_arrays(ts, ohlc, [], res_seconds=DAY) == 0
    assert repair_stale_arrays(ts, ohlc, [], res_seconds=DAY, prev_close=167.5) == 1
    assert ohlc[0][0] == 167.5


def test_array_repair_leaves_gaps_and_crypto_alone():
    from chartkar.core.candle_clean import repair_stale_arrays

    ts, gap = _arrays([_bar(0, 99, 101, 98, 100), _bar(DAY, 320, 330, 300, 310)])
    before = gap.copy()
    assert repair_stale_arrays(ts, gap, [], res_seconds=DAY) == 0
    assert (gap == before).all()
    ts, ohlc = _arrays(_bkng_days())
    assert repair_stale_arrays(ts, ohlc, [], res_seconds=DAY, allow_threshold=False) == 0
    assert ohlc[1][0] == 4187.5


# Real Capital.com SNDK daily bars (bid) around the 2026-11-20 8:1 split, which
# Capital never back-adjusted: 746 on the 19th, 80 at the close of the 20th.
SNDK_SPLIT = Split(ts=1795185000, ratio=8.0)
_SNDK = [
    (1794528000, 954.79, 965.99, 848.22, 872.73),
    (1794787200, 875.75, 876.89, 795.01, 812.06),
    (1794873600, 812.06, 851.46, 749.17, 836.75),
    (1794960000, 836.39, 844.38, 753.6, 781.76),
    (1795046400, 781.76, 845.88, 742.04, 746.32),
    (1795132800, 746.48, 749.3, 78.22, 80.56),
    (1795392000, 83.51, 100.4, 81.22, 87.92),
    (1795478400, 87.89, 89.92, 74.78, 77.05),
    (1795564800, 77.05, 77.6, 66.92, 74.52),
]


def _sndk() -> list[Candle]:
    return [_bar(t, o, h, lo, c) for t, o, h, lo, c in _SNDK]


def test_unadjusted_series_jumps_at_the_split_day():
    assert split_boundary(_sndk(), SNDK_SPLIT) == 1795132800


def test_adjusted_series_needs_nothing():
    adjusted = adjust_for_splits(_sndk(), [Adjustment(0, 1795132800, 8.0)])
    assert split_boundary(adjusted, SNDK_SPLIT) == 0


def test_series_that_stops_before_the_split_is_undecided():
    assert split_boundary(_sndk()[:5], SNDK_SPLIT) is None
    assert split_boundary(_sndk()[5:], SNDK_SPLIT) is None


def test_bkng_adjusted_history_with_a_stale_open_is_not_scaled():
    assert split_boundary(_bkng_days(), BKNG_SPLIT) == 0


def test_adjust_divides_prices_and_multiplies_volume_before_the_boundary():
    bars = [replace(b, volume=100.0) for b in _sndk()]
    out = adjust_for_splits(bars, [Adjustment(0, 1795132800, 8.0)])
    assert out[4].close == pytest.approx(746.32 / 8)
    assert out[4].high == pytest.approx(845.88 / 8)
    assert out[4].volume == 800.0
    assert out[5:] == bars[5:]
    # The split-day bar is then a stale print the existing repair fixes.
    fixed, repairs = repair_stale_prints(out, [SNDK_SPLIT], res_seconds=DAY)
    assert [r.index for r in repairs] == [5]
    assert fixed[5].open == pytest.approx(746.32 / 8)
    assert fixed[5].high == pytest.approx(746.32 / 8)


def test_two_splits_compound():
    bars = [_bar(0, 800, 800, 800, 800), _bar(DAY, 100, 100, 100, 100),
            _bar(2 * DAY, 50, 50, 50, 50)]
    out = adjust_for_splits(bars, [Adjustment(0, DAY, 8.0), Adjustment(0, 2 * DAY, 2.0)])
    assert [b.close for b in out] == [50, 50, 50]


def test_adjust_arrays_matches_candles():
    ts = np.array([t for t, *_ in _SNDK], dtype=np.int64)
    ohlc = np.array([row[1:] for row in _SNDK], dtype=np.float64)
    applied = adjust_arrays(ts, ohlc, [SNDK_SPLIT])
    assert applied == [Adjustment(0, 1795132800, 8.0)]
    want = adjust_for_splits(_sndk(), applied)
    assert np.allclose(ohlc[:, 3], [b.close for b in want])


def test_hours_that_start_on_the_split_day_still_find_the_jump():
    # Capital's hosted SNDK hours begin at 2026-11-20 00:00, still at the old
    # price; 02:00 is the first post-split print.
    t0 = 1795132800
    hours = [
        _bar(t0, 746.48, 749.3, 733.21, 734.77),
        _bar(t0 + 2 * 3600, 91.84, 91.84, 91.84, 91.84),
        _bar(t0 + 9 * 3600, 90.17, 90.71, 87.77, 88.43),
    ]
    assert split_boundary(hours, SNDK_SPLIT) == t0 + 2 * 3600


def test_weekly_bars_find_the_jump_from_the_week_before():
    # Hosted Capital SNDK WEEK bid: the split week mixes 875 and 80.
    weeks = [
        _bar(1793664000, 1185.3, 1185.61, 791.76, 837.84),
        _bar(1794268800, 800.55, 1010.6, 800.55, 872.73),
        _bar(1794873600, 875.75, 876.89, 78.22, 80.56),
        _bar(1795478400, 83.51, 100.4, 66.92, 85.2),
        _bar(1796083200, 88.94, 107.58, 85.15, 101.51),
    ]
    assert split_boundary(weeks, SNDK_SPLIT, 7 * DAY) == 1794873600
    out = adjust_for_splits(weeks, [Adjustment(0, 1794873600, 8.0)])
    fixed, repairs = repair_stale_prints(out, [SNDK_SPLIT], res_seconds=7 * DAY)
    assert [r.index for r in repairs] == [2]
    assert fixed[2].high == pytest.approx(872.73 / 8)



def test_small_ratios_are_never_adjusted():
    # A 1.05 stock dividend: a 5% day near the date must not count as the jump.
    bars = [_bar(1795046400, 100, 100, 100, 100), _bar(1795132800, 95.2, 95.2, 95.2, 95.2)]
    assert split_boundary(bars, Split(ts=1795185000, ratio=1.05)) == 0
    assert split_boundary(bars, Split(ts=1795185000, ratio=1.25)) == 0


def test_unadjusted_run_starts_after_adjusted_backfill():
    # Adjusted bars (90s) backfilled below unadjusted ones (740s), then the split.
    ts = np.array([0, DAY, 2 * DAY, 3 * DAY, 4 * DAY], dtype=np.int64)
    close = np.array([91.0, 92.0, 745.0, 746.0, 80.0])
    assert unadjusted_start(ts, close, 4 * DAY, 8.0) == 2 * DAY
    assert unadjusted_start(ts[2:], close[2:], 4 * DAY, 8.0) == 0
    ohlc = np.repeat(close[:, None], 4, axis=1)
    applied = adjust_arrays(ts, ohlc, [Split(ts=4 * DAY, ratio=8.0)])
    assert applied == [Adjustment(2 * DAY, 4 * DAY, 8.0)]
    assert np.allclose(ohlc[:, 3], [91.0, 92.0, 745 / 8, 746 / 8, 80.0])


def test_one_bad_bar_at_the_ratio_is_multiplied_back_not_a_split():
    # Capital's NVDA DAY around the 2024-06-10 10:1 split, already adjusted
    # except that one bar.
    nvda = Split(ts=1718026200, ratio=10.0)
    bars = [
        _bar(1717718400, 121.16, 121.89, 117.7, 120.82),
        _bar(1717977600, 12.08, 12.3, 11.65, 12.15),
        _bar(1718064000, 122.1, 122.76, 118.69, 121.0),
    ]
    assert split_boundary(bars, nvda) == 0
    assert lone_prints(bars, nvda) == [1717977600]
    out = adjust_for_splits(bars, [Adjustment(1717977600, 1717977601, 0.1)])
    assert out[1].close == pytest.approx(121.5)
