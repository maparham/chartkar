"""Stock split history from Yahoo Finance, for any broker's equity symbols.

Two readers: the candle repair hook (confirms a stale pre-split print on the
split day, see core/candle_clean.py) and the chart's split markers
(/api/market/{epic}/splits). Splits are announced weeks ahead and never
change after the fact, so one lookup per symbol per day is plenty.

Every failure reads as "no splits" for the caller. Yahoo saying it does not
know the symbol (404, "possibly delisted") is cached like a hit, so such
symbols cost one call per TTL. Any other failure (a network error, a rate
limit) is retried after _RETRY_S and never replaces a list we already had:
one failed lookup for SNDK once dropped its 8:1 split for a whole day, and the
chart went back to the unadjusted 746 -> 80 cliff. Split lists also live on
disk (SplitRegistry's store), so a restart while Yahoo is down keeps them.
yfinance raises instead of returning empty here (yfinance.py sets
hide_exceptions=False process-wide), hence the blanket catch.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
from collections.abc import Callable
from typing import Generic, Protocol, TypeVar

from chartkar.brokers.yfinance import _INSTRUMENTS
from chartkar.core.candle_clean import Split

log = logging.getLogger(__name__)

# A plain equity ticker, optionally with a share class or exchange suffix
# (BRK-B, VOD.L). Rules out Capital's OIL_CRUDE / NATURALGAS style epics.
_TICKER_RE = re.compile(r"^[A-Z][A-Z0-9]{0,5}(?:[.-][A-Z]{1,2})?$")
_EQUITY_KINDS = frozenset({"stock", "etf"})
# How soon a lookup that failed for a reason other than "unknown symbol" is
# tried again.
_RETRY_S = 300.0
_UNKNOWN_RE = re.compile(r"404|delisted|no timezone|not found", re.I)


def yahoo_ticker(epic: str) -> str | None:
    """The Yahoo ticker to ask about `epic`'s splits, or None when it is not an
    equity. The curated yfinance catalogue decides for the symbols it knows
    (US100 is an index there, EURUSD fx); anything else passes through when it
    is ticker-shaped. A wrong guess (Capital's GOLD is Barrick on Yahoo) is
    harmless to the repair, which also needs the bar itself to match the ratio;
    the markers endpoint gates on the broker's instrument type as well."""
    info = _INSTRUMENTS.get(epic)
    if info is not None:
        return info.ticker if info.kind in _EQUITY_KINDS else None
    return epic if _TICKER_RE.match(epic or "") else None


def fetch_yahoo_splits(ticker: str) -> list[Split]:
    """Blocking yfinance call; run it in a thread."""
    import yfinance as yf

    series = yf.Ticker(ticker).splits
    return [
        Split(ts=int(idx.timestamp()), ratio=float(ratio))
        for idx, ratio in series.items()
        if ratio and ratio > 0
    ]


class _Dated(Protocol):
    @property
    def ts(self) -> int: ...


T = TypeVar("T", bound=_Dated)


class YahooTickerCache(Generic[T]):
    """Per-ticker Yahoo lookup with a TTL cache, in-flight dedupe and a
    timeout. Shared by splits and earnings (brokers/yahoo_earnings.py)."""

    def __init__(
        self,
        fetch: Callable[[str], list[T]],
        *,
        ttl_s: float,
        timeout_s: float = 5.0,
        what: str = "lookup",
    ) -> None:
        self._fetch = fetch
        self._ttl_s = ttl_s
        self._timeout_s = timeout_s
        self._what = what
        self._cache: dict[str, tuple[float, list[T]]] = {}
        self._inflight: dict[str, asyncio.Task] = {}
        # Epic -> ticker a broker named (IG/MT5 epics are not tickers), so a
        # later peek or get by epic alone finds the same entry.
        self._alias: dict[str, str] = {}

    def _ticker(self, epic: str) -> str | None:
        return self._alias.get(epic) or yahoo_ticker(epic)

    def peek(self, epic: str) -> list[T] | None:
        """Cached rows without fetching; None when unknown or expired."""
        ticker = self._ticker(epic)
        if ticker is None:
            return []
        hit = self._cache.get(ticker)
        if hit is None or time.monotonic() - hit[0] > self._ttl_s:
            return None
        return hit[1]

    async def get(self, epic: str, ticker: str | None = None) -> list[T]:
        """Rows for `epic`, oldest first; [] for non-equities and on any
        failure. `ticker` is the Yahoo ticker when the broker names one (see
        brokers/yahoo_listing.py); it is remembered for `epic`. A lookup that
        outlives `timeout_s` answers [] now and still lands in the cache for
        the next caller."""
        if ticker:
            self._alias[epic] = ticker
        ticker = self._ticker(epic)
        if ticker is None:
            return []
        hit = self.peek(epic)
        if hit is not None:
            return hit
        task = self._inflight.get(ticker)
        if task is None:
            task = asyncio.create_task(self._load(ticker))
            self._inflight[ticker] = task
        try:
            return await asyncio.wait_for(asyncio.shield(task), self._timeout_s)
        except asyncio.TimeoutError:
            log.info("%s lookup for %s timed out after %.1fs", self._what, ticker, self._timeout_s)
            return []

    def _fallback(self, ticker: str) -> list[T] | None:
        """Rows to keep serving when a lookup fails: the last good answer."""
        hit = self._cache.get(ticker)
        return hit[1] if hit is not None and hit[1] else None

    def _saved(self, ticker: str, rows: list[T]) -> None:
        """A good answer arrived (subclasses persist it)."""

    async def _load(self, ticker: str) -> list[T]:
        try:
            rows = sorted(await asyncio.to_thread(self._fetch, ticker), key=lambda r: r.ts)
            stamp = time.monotonic()
            self._saved(ticker, rows)
        except Exception as e:  # noqa: BLE001 - every failure means "none"
            log.info("%s lookup for %s failed: %s", self._what, ticker, e)
            stamp = time.monotonic()
            if not _UNKNOWN_RE.search(str(e)):
                stamp -= max(self._ttl_s - _RETRY_S, 0.0)  # expires in _RETRY_S
            rows = self._fallback(ticker) or []
        finally:
            self._inflight.pop(ticker, None)
        self._cache[ticker] = (stamp, rows)
        return rows


class SplitRegistry(YahooTickerCache[Split]):
    """Splits never change after the fact, so every good list is also kept in
    a small JSON file (`store`) and served when Yahoo fails, even right after
    a restart."""

    def __init__(
        self,
        fetch: Callable[[str], list[Split]] = fetch_yahoo_splits,
        *,
        ttl_s: float = 86_400.0,
        timeout_s: float = 5.0,
        store: str | None = None,
    ) -> None:
        super().__init__(fetch, ttl_s=ttl_s, timeout_s=timeout_s, what="split")
        self._store = store
        self._known: dict[str, list[Split]] = {}
        if store:
            try:
                with open(store) as f:
                    raw = json.load(f)
                self._known = {
                    t: [Split(ts=int(a), ratio=float(b)) for a, b in rows]
                    for t, rows in raw.items()
                }
            except FileNotFoundError:
                pass
            except Exception as e:  # noqa: BLE001 - a bad file only costs lookups
                log.warning("split store %s unreadable: %s", store, e)

    def _stale(self, ticker: str) -> list[Split] | None:
        """Any answer we have, however old: this process's, else the store's."""
        hit = self._cache.get(ticker)
        if hit is not None:
            return hit[1]
        return self._known.get(ticker)

    def peek(self, epic: str) -> list[Split] | None:
        hit = super().peek(epic)
        if hit is None:
            ticker = self._ticker(epic)
            return self._stale(ticker) if ticker else None
        return hit

    async def get(self, epic: str, ticker: str | None = None) -> list[Split]:
        """Like the base get, but an answer we already have (even an expired
        one, or one from the store) is returned at once, and the daily check
        for new splits runs in the background. Only a symbol never looked up
        before waits for Yahoo."""
        if ticker:
            self._alias[epic] = ticker
        t = self._ticker(epic)
        if t is None:
            return []
        hit = self._cache.get(t)
        if hit is not None and time.monotonic() - hit[0] <= self._ttl_s:
            return hit[1]
        stale = self._stale(t)
        if stale is None:
            return await super().get(epic)
        if t not in self._inflight:
            self._inflight[t] = asyncio.create_task(self._load(t))
        return stale

    def _fallback(self, ticker: str) -> list[Split] | None:
        return super()._fallback(ticker) or self._known.get(ticker) or None

    def _saved(self, ticker: str, rows: list[Split]) -> None:
        if self._known.get(ticker) == rows:
            return
        self._known[ticker] = rows
        if not self._store:
            return
        tmp = f"{self._store}.tmp"
        try:
            with open(tmp, "w") as f:
                json.dump({t: [[s.ts, s.ratio] for s in r] for t, r in self._known.items()}, f)
            os.replace(tmp, self._store)
        except OSError as e:
            log.warning("split store %s not written: %s", self._store, e)


def _store_path() -> str:
    from chartkar.config import settings

    return os.path.join(os.path.dirname(os.path.abspath(settings.candle_db_path)), "yahoo_splits.json")


SPLITS = SplitRegistry(store=_store_path())
