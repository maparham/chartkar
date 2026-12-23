// The trading dock: the whole open book (positions + resting orders across every
// symbol) for the selected environment (paper), modelled on TradingView's bottom
// panel. Driven by the shared trades poll (one poll, fanned out — see trading.ts).
//
// Always docked under the chart; collapsible to just its header bar (persisted).
// A TV-style header strip shows account stats; Positions / Orders tabs split the
// book; the table carries Side / Qty / Avg fill / TP / SL / P&L with per-row
// pencil (edit) + ✕ (close/cancel) actions.
//
// Editing levels: double-click a row (or its pencil) to open the order ticket in
// edit mode; or drag a line on the chart (SL/TP any time; an order's price line
// after pressing Edit). A drag stages a PENDING change here; this panel shows a
// combined Apply / Discard for all staged changes, so a poll never snaps a
// half-edited line back. Apply writes them to the broker.

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useSignalValue } from "./lib/signalHooks";
import { findPositionAlert, isAccountMonitorable, loadMoveRules, loadAccountAlerts, METRIC_LABELS, type AccountMetric } from "./lib/alertsApi";
import {
  applyLevels,
  cancelWorkingOrder,
  closePosition,
  refreshTrades,
  subscribeLivePrices,
  subscribeTrades,
  accountSupportsHistory,
  brokerLabel,
  brokerOf,
  historyAccountsSignal,
  isDataOnlyBroker,
  isRealMoneyAccount,
  isAdminAccount,
  isCapital,
  tradeLabel,
  type TradeView,
  type TradeAccount,
  type BrokerAccount,
  type AccountSummary,
} from "./lib/trading";
import { groupPositions, type PositionGroup } from "./lib/positionGroups";
import {
  pendingEditsSignal,
  editTradeSignal,
  tradeLineUiSignal,
  toggleTradeHidden,
  setTradeHovered,
  toggleTradeSelected,
  draggingLineSignal,
  accountAlertRequest,
  openTradeEditor,
  alertsChanged,
  requestConfirm,
  type PendingEdit,
} from "./lib/signals";
import { accountStats, enrichTrade, type EnrichedTrade } from "./lib/accountStats";
import type { TradingSettings } from "./theme";
import type { TradeRow } from "./lib/tradeList";
import Tooltip from "./components/Tooltip";
import { moveRuleText } from "./lib/moveRuleLines";
import { PositionsHead } from "./PositionsTable";
import {
  DEFAULT_SORT,
  cash,
  groupCells,
  nextSort,
  positionCells,
  sortCompare,
  type SortKey,
  type SortState,
  type TableTab,
} from "./lib/positionsTable";
import HistoryPane from "./HistoryPane";
import AllAccountsPane from "./AllAccountsPane";
import { useAllAccounts } from "./app/useAllAccounts";

interface Props {
  account?: TradeAccount;
  // All registered accounts (from GET /api/brokers). The dock's account strip shows
  // a tab per account OF THE ACTIVE BROKER so you can switch env (paper/demo/live)
  // WITHOUT changing the workspace; switching broker is the tab-bar selector's job.
  accounts?: BrokerAccount[];
  onAccountChange?: (account: TradeAccount) => void;
  // Real per-account balance/currency for a live account (null for paper → the strip
  // uses the configured paper balance). Lets the dock show the account's TRUE figures.
  accountSummary?: AccountSummary | null;
  // The focused chart's symbol — used ONLY to highlight its rows, never to filter:
  // this panel shows the WHOLE book (every symbol with an open position/order).
  focusedEpic?: string;
  // Per-symbol price precision (the book spans symbols); falls back to `precision`.
  precisionFor?: (epic: string) => number;
  precision?: number;
  // Account math for the header stats strip (balance / leverage / currency).
  trading: TradingSettings;
  // Editing a row re-scopes the chart to its symbol; selecting then opens the order
  // ticket in edit mode (setTradeSelected reveals the panel — no separate callback).
  onJumpToEpic?: (epic: string, precisionGuess?: number) => void;
  /** History tab row click: show that closed trade on its chart. */
  onSelectTrade?: (row: TradeRow) => void;
  /** All accounts tab row click: open that position, switching account first if needed. */
  onOpenAccountPosition?: (account: TradeAccount, epic: string, dealId: string) => void;
  // When false, a dragged level applies immediately (no Apply/Discard bar).
  confirmLineEdits?: boolean;
  // Dock maximized to fill the chart view (owned by App, which hides the workspace).
  maximized?: boolean;
  onToggleMaximize?: () => void;
}

// A trade row enriched with the derived figures TV shows (last price, P&L %, trade
// /market value, per-row leverage + margin). All approximate, internally coherent
// with our paper P&L — see lib/orderInfo. Sortable columns read straight off this.
type RowExt = EnrichedTrade;
const COLLAPSE_KEY = "tradeDockCollapsed";
// User-dragged dock height in px; absent means content-sized (the default).
const HEIGHT_KEY = "tradeDockHeight";
const MIN_DOCK_H = 90;
// Always leave this much of the window above the dock (toolbar, tab strip and
// a usable chart).
const CHART_RESERVE_H = 220;
const clampDockHeight = (h: number) =>
  Math.round(Math.max(MIN_DOCK_H, Math.min(h, window.innerHeight - CHART_RESERVE_H)));

// Env tab label (paper/demo/live → Paper/Demo/Live) and its risk tier, mirroring the
// The dock's tabs: the table tabs plus the All accounts glance (kept out of
// TableTab, which also drives column labels and the mobile view).
type DockTab = TableTab | "accounts";

// broker selector's old tiering so a real-money tab still reads red.
function envLabel(env: string): string {
  return env.charAt(0).toUpperCase() + env.slice(1);
}
function acctTier(a: BrokerAccount): "paper" | "demo" | "live" {
  if (a.isRealMoney) return "live";
  return a.env === "paper" ? "paper" : "demo";
}

export default function PositionsPanel({
  account = "capital:paper",
  accounts = [],
  onAccountChange,
  accountSummary,
  focusedEpic,
  precisionFor,
  precision = 2,
  trading,
  onJumpToEpic,
  onSelectTrade,
  onOpenAccountPosition,
  confirmLineEdits = true,
  maximized = false,
  onToggleMaximize,
}: Props) {
  const [all, setAll] = useState<TradeView[]>([]);
  const [pending, setPending] = useState<Record<string, PendingEdit>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // Symbols whose position group is folded to just its header row.
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(() => new Set());
  const [editId, setEditId] = useState<string | null>(editTradeSignal.value);
  const [hidden, setHidden] = useState<string[]>(tradeLineUiSignal.value.hidden);
  // Hovered/selected trade ids, mirrored from the chart so a line hover/select
  // lights up its dock row (and vice-versa — the row writes these too).
  const [hoveredId, setHoveredId] = useState<string | null>(tradeLineUiSignal.value.hovered);
  const [selectedId, setSelectedId] = useState<string | null>(tradeLineUiSignal.value.selected);
  // Paused auto-apply while a chart line is being dragged (no-confirm mode).
  const [lineDragging, setLineDragging] = useState<boolean>(draggingLineSignal.value);
  const [tab, setTab] = useState<DockTab>("positions");
  const [sort, setSort] = useState<SortState>(DEFAULT_SORT);
  // Re-render when the broker-reported history account list lands (GET /api/brokers),
  // so the History tab appears without a manual account switch.
  const [, setHistoryAccountsTick] = useState(0);
  useEffect(() => historyAccountsSignal.subscribe(() => setHistoryAccountsTick((n) => n + 1)), []);
  const [collapsed, setCollapsed] = useState<boolean>(() => {
    try {
      return localStorage.getItem(COLLAPSE_KEY) === "1";
    } catch {
      return false;
    }
  });

  const [dockHeight, setDockHeight] = useState<number | null>(() => {
    try {
      const v = Number(localStorage.getItem(HEIGHT_KEY));
      return Number.isFinite(v) && v > 0 ? v : null;
    } catch {
      return null;
    }
  });
  const sectionRef = useRef<HTMLElement>(null);
  // Ends an in-flight drag; also run on unmount so no window listener leaks.
  const endResizeRef = useRef<(() => void) | null>(null);
  useEffect(() => () => endResizeRef.current?.(), []);
  // Re-clamp a dragged height when the window shrinks; the dock may not
  // re-render on its own while no prices stream.
  const [, setWinTick] = useState(0);
  useEffect(() => {
    if (dockHeight == null) return;
    const onResize = () => setWinTick((n) => n + 1);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [dockHeight]);
  function saveDockHeight(h: number | null) {
    try {
      if (h == null) localStorage.removeItem(HEIGHT_KEY);
      else localStorage.setItem(HEIGHT_KEY, String(h));
    } catch {
      /* ignore */
    }
  }
  // Drag the dock's top edge to resize it; double-click goes back to content-sized.
  function startResize(e: ReactPointerEvent<HTMLDivElement>) {
    if (e.button !== 0 || !sectionRef.current) return;
    e.preventDefault();
    const startY = e.clientY;
    const startH = sectionRef.current.getBoundingClientRect().height;
    // Null until the pointer moves, so a plain click (or the first half of the
    // reset double-click) never pins the content-sized dock to a fixed height.
    let last: number | null = null;
    // One render per frame, not per pointer event: the whole book re-renders.
    let frame = 0;
    const move = (ev: PointerEvent) => {
      last = clampDockHeight(startH + (startY - ev.clientY));
      if (!frame) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          setDockHeight(last);
        });
      }
    };
    const end = () => {
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
      document.body.classList.remove("pp-resizing");
      endResizeRef.current = null;
    };
    const up = () => {
      end();
      if (last != null) {
        setDockHeight(last);
        saveDockHeight(last);
      }
    };
    endResizeRef.current?.();
    endResizeRef.current = end;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    document.body.classList.add("pp-resizing");
  }
  function resetDockHeight() {
    setDockHeight(null);
    saveDockHeight(null);
  }

  useEffect(() => subscribeTrades(setAll), []);
  // Re-render on each streamed price so P&L marks to market live — without polling
  // the server (the dock fetches positions only on actual changes; see trading.ts).
  const [, setPriceTick] = useState(0);
  useEffect(() => subscribeLivePrices(() => setPriceTick((n) => n + 1)), []);
  useEffect(() => draggingLineSignal.subscribe(setLineDragging), []);
  useEffect(() => pendingEditsSignal.subscribe(setPending), []);
  useEffect(() => editTradeSignal.subscribe(setEditId), []);
  useEffect(
    () =>
      tradeLineUiSignal.subscribe((ui) => {
        setHidden(ui.hidden);
        setHoveredId(ui.hovered);
        setSelectedId(ui.selected);
      }),
    [],
  );

  // Account tabs for the active broker. Always render at least the active account
  // (so a single-account broker still shows its tab) even before /api/brokers loads.
  const activeBroker = brokerOf(account);
  const dataOnly = isDataOnlyBroker(activeBroker);
  const brokerAccounts =
    accounts.filter((a) => a.broker === activeBroker);
  const acctTabs: BrokerAccount[] =
    brokerAccounts.length > 0
      ? brokerAccounts
      : [{ key: account, broker: activeBroker, env: account.split(":")[1] ?? "paper", isRealMoney: false }];

  const trades = all; // whole book — every symbol, not just the focused chart
  const positions = trades.filter((t) => t.kind === "position");
  const orders = trades.filter((t) => t.kind === "order");
  const hasHistory = accountSupportsHistory(account);
  // Other accounts' positions (All accounts tab). Called before the data-only
  // early return so the hook order never changes.
  const allAccounts = useAllAccounts({
    accounts,
    active: account,
    activePositions: positions,
    activeSummary: accountSummary ?? null,
    open: tab === "accounts" && !collapsed,
    enabled: !dataOnly,
  });
  // Switching to an account without history (or losing every dealing account)
  // while its tab is open falls back.
  const shownTab: DockTab =
    (tab === "history" && !hasHistory) || (tab === "accounts" && !allAccounts.hasAccounts)
      ? "positions"
      : tab;
  const rows = shownTab === "positions" ? positions : orders;

  const toggleSort = (key: SortKey) => setSort((s) => nextSort(s, key));
  const precOf = (e: string) => precisionFor?.(e) ?? precision;
  const fmt = (n: number, p = precision) => n.toFixed(p);
  // A table level at precision `p`, "—" when absent.
  const levelFmt = (p: number) => (n: number | null) => (n != null ? fmt(n, p) : "—");
  // A live account reports its real currency; otherwise the configured paper one.
  const isLive = isRealMoneyAccount(account);
  const cur = accountSummary?.currency ?? trading.accountCurrency;

  // Account stats: the shared derivation in lib/accountStats.ts (the mobile
  // positions tab shows the same strip). Recomputed each render, which the
  // live-price subscription drives.
  const stats = accountStats({
    positions, orders, summary: accountSummary, trading, broker: activeBroker, isLive,
  });
  const { pnl, balance, available, accountMargin, ordersMargin, equity, marginBuffer, marginLevel, noBrokerData } = stats;
  // Account alerts: a bell on the figures the server can watch. Only real
  // Capital/IG accounts are monitorable (paper has no broker summary).
  useSignalValue(alertsChanged);
  const canAlert = isAccountMonitorable(account) && isAdminAccount();
  const acctAlerts = canAlert ? loadAccountAlerts(account) : [];
  const bell = (metric: AccountMetric) => {
    if (!canAlert) return {};
    const existing = acctAlerts.find((a) => a.metric === metric);
    return {
      hasAlert: !!existing,
      alertLabel: `Alert on ${METRIC_LABELS[metric].toLowerCase()}`,
      onAlert: () =>
        accountAlertRequest.set(
          existing ? { mode: "edit", id: existing.id } : { mode: "create", account, metric },
        ),
    };
  };
  // The broker's margin-call / close-out thresholds on the margin level above (a tooltip
  // note so a trader knows how far the % can fall). Capital.com publishes these; other
  // brokers omit the note until their levels are known.
  // https://capital.com/en-eu/ways-to-trade/margin-calls
  const marginCallNote =
    isCapital(activeBroker)
      ? " Capital.com issues a margin call at 100% (no new trades) and again at 75%; at 50% or below it starts closing positions (margin close-out)."
      : "";
  const money = (n: number) => (noBrokerData ? "—" : `${cash(n)} ${cur}`);
  const pct = (n: number | null) => (noBrokerData || n == null ? "—" : `${n.toFixed(2)}%`);

  // P&L carries a directional caret + sign-driven tone (the one coloured stat).
  const pnlTone = pnl > 0 ? "pp-pos" : pnl < 0 ? "pp-neg" : "";
  const caret = pnl > 0 ? "▲" : pnl < 0 ? "▼" : "";
  const posCount = positions.length;

  const enrich = (t: TradeView): RowExt => enrichTrade(t, stats, isLive);

  // Sorted view of the active tab (nulls sink; see PositionsTable.sortCompare).
  const compare = sortCompare(sort);
  const sorted = rows.map(enrich).sort(compare);
  // Positions of one symbol sit together under a group header carrying their
  // roll-up (net size, average entry, total P&L, ...). Groups sort by their
  // aggregate, positions by their own value; a lone position renders as a plain row.
  const groups: PositionGroup<RowExt>[] | null =
    shownTab === "positions" ? groupPositions(sorted).sort(compare) : null;
  const toggleGroup = (epic: string) =>
    setCollapsedGroups((s) => {
      const next = new Set(s);
      if (next.has(epic)) next.delete(epic);
      else next.add(epic);
      return next;
    });

  // One position / order row. `inGroup` positions sit under their symbol's header row.
  const renderPosition = (t: RowExt, inGroup: boolean) => {
    const long = t.side === "buy";
    const isOrder = t.kind === "order";
    const linesHidden = hidden.includes(t.id);
    const prec = precOf(t.epic);
    const isFocused = focusedEpic != null && t.epic === focusedEpic;
    return (
      <Tooltip key={t.id} asChild content={["Click: open chart.", "Double-click: edit."]}>
        <tr
          className={`pp-row pp-dir-${long ? "long" : "short"}${inGroup ? " pp-member" : ""}${
            editId === t.id ? " pp-editing" : ""
          }${isFocused ? " pp-focused" : ""}${
            selectedId === t.id ? " pp-selected" : ""
          }${hoveredId === t.id ? " pp-hovered" : ""}`}
          // Single click → open/focus the chart for this trade's symbol
          // AND (de)select the trade, so its chart lines + this row light
          // up together. Double click → also reveal the ticket in edit mode.
          onClick={() => {
            onJumpToEpic?.(t.epic);
            toggleTradeSelected(t.id);
          }}
          onDoubleClick={() => edit(t)}
          onMouseEnter={() => setTradeHovered(t.id)}
          onMouseLeave={() => {
            if (tradeLineUiSignal.value.hovered === t.id) setTradeHovered(null);
          }}
        >
          {positionCells(t, levelFmt(prec))}
          <td className="pp-c-act">
            <div className="pp-actions">
              <Tooltip content={linesHidden ? "Show lines on chart" : "Hide lines on chart"}>
                <button
                  className={`pp-iconbtn${linesHidden ? " off" : ""}`}
                  aria-pressed={linesHidden}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleTradeHidden(t.id);
                  }}
                >
                  <EyeIcon hidden={linesHidden} />
                </button>
              </Tooltip>
              {!isOrder && (() => {
                const warnOn = !!(findPositionAlert(t.id, "sl") || findPositionAlert(t.id, "tp"));
                return (
                  <Tooltip content="Warn near SL/TP">
                    <button
                      className={`pp-iconbtn pp-iconbtn-warn${warnOn ? " on" : ""}`}
                      aria-label="Warn near SL/TP"
                      aria-pressed={warnOn}
                      onClick={(e) => {
                        e.stopPropagation();
                        onJumpToEpic?.(t.epic);
                        openTradeEditor(t.id, "price", "alerts");
                      }}
                    >
                      <BellIcon filled={warnOn} />
                    </button>
                  </Tooltip>
                );
              })()}
              {!isOrder && (() => {
                const rules = loadMoveRules({ dealId: t.id });
                if (rules.length === 0) return null;
                return (
                  <Tooltip content={rules.map(moveRuleText)}>
                    <button
                      className="pp-iconbtn pp-iconbtn-warn on"
                      aria-label="Move rules"
                      onClick={(e) => {
                        e.stopPropagation();
                        onJumpToEpic?.(t.epic);
                        openTradeEditor(t.id, rules[0].action.field === "sl" ? "stop" : "tp", "automation");
                      }}
                    >
                      <MoveRuleIcon />
                    </button>
                  </Tooltip>
                );
              })()}
              <Tooltip content="Edit levels">
                <button
                  className="pp-iconbtn"
                  onClick={(e) => {
                    e.stopPropagation();
                    edit(t);
                  }}
                >
                  <PencilIcon />
                </button>
              </Tooltip>
              <Tooltip content={isOrder ? "Cancel order" : "Close position"}>
                <button
                  className="pp-iconbtn pp-iconbtn-x"
                  disabled={busy === t.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    act(t);
                  }}
                >
                  <CloseIcon />
                </button>
              </Tooltip>
            </div>
          </td>
        </tr>
      </Tooltip>
                    );
  };

  function applyCollapsed(next: boolean) {
    // Collapsing while maximized makes no sense (the workspace is hidden) — drop
    // out of maximize first so the chart comes back.
    if (next && maximized) onToggleMaximize?.();
    setCollapsed(next);
    try {
      localStorage.setItem(COLLAPSE_KEY, next ? "1" : "0");
    } catch {
      /* ignore */
    }
  }
  // Maximize fills the chart view with the dock; expand first if collapsed so there
  // is something to fill.
  function clickMaximize() {
    if (collapsed) applyCollapsed(false);
    onToggleMaximize?.();
  }

  // Staged changes for the trades this panel shows, paired with their trade. The
  // trade currently open in the edit ticket is EXCLUDED — its pending edits are
  // owned by the ticket's Update/Cancel, so the panel must not also stage them
  // (which would double up the bar and, with auto-apply, fire on every keystroke).
  const staged = trades
    .map((t) => ({ trade: t, edit: pending[t.id] }))
    .filter(
      (x): x is { trade: TradeView; edit: PendingEdit } =>
        x.trade.id !== editId &&
        !!x.edit &&
        (x.edit.price != null || x.edit.stop != null || x.edit.takeProfit != null),
    );

  // Open the order ticket in edit mode for `t`: re-scope the chart to its symbol
  // (so the draggable SL/TP lines are visible), then SELECT it — setTradeSelected is
  // the single path that loads edit mode + reveals the panel + discards the outgoing
  // trade's un-applied edits. Triggered by a row double-click or its pencil.
  function edit(t: TradeView) {
    onJumpToEpic?.(t.epic);
    openTradeEditor(t.id, "price");
  }

  function clearStaged() {
    // Drop pending for the shown trades (leave other epics' pending intact, and
    // leave the trade open in the edit ticket alone — its pending is owned by
    // EditTicket's Update/Cancel, not the panel's Apply/Discard).
    const next = { ...pendingEditsSignal.value };
    for (const t of trades) if (t.id !== editId) delete next[t.id];
    pendingEditsSignal.set(next);
  }

  // Suppress-confirmation: when the user opted out, apply a staged drag at once
  // instead of waiting for the Apply button. Keyed on the staged CONTENT (levels,
  // not just count) so a NEW drag re-applies, but a drag the broker REJECTED isn't
  // retried in a tight loop — applyAll leaves `staged` intact on failure, and busy
  // cycling apply→null would otherwise re-fire this effect forever.
  const stagedKey = staged
    .map((s) => `${s.trade.id}:${s.edit.price ?? ""}:${s.edit.stop ?? ""}:${s.edit.takeProfit ?? ""}`)
    .join("|");
  const autoAppliedKey = useRef<string>("");
  useEffect(() => {
    if (
      !confirmLineEdits &&
      !lineDragging && // wait for the drag to END (no per-pixel broker writes)
      staged.length > 0 &&
      busy == null &&
      autoAppliedKey.current !== stagedKey
    ) {
      autoAppliedKey.current = stagedKey;
      void applyAll();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confirmLineEdits, stagedKey, busy, lineDragging]);

  async function applyAll() {
    setBusy("apply");
    setError(null);
    try {
      for (const { trade, edit } of staged) {
        await applyLevels(
          trade,
          {
            // Entry repricing only applies to a resting order.
            limit_level: trade.kind === "order" ? edit.price ?? null : null,
            stop_level: edit.stop ?? null,
            take_profit_level: edit.takeProfit ?? null,
          },
          account,
        );
      }
      clearStaged();
      refreshTrades();
      // Allow a later identical drag to auto-apply again (the guard only exists to
      // stop retrying a REJECTED set; a success clears it).
      autoAppliedKey.current = "";
    } catch (e) {
      setError(e instanceof Error ? e.message : "Apply failed.");
    } finally {
      setBusy(null);
    }
  }

  function act(t: TradeView) {
    const isOrder = t.kind === "order";
    const label = tradeLabel(t.kind, t.side);
    requestConfirm({
      title: isOrder ? "Cancel order" : "Close position",
      message: isOrder
        ? `Cancel this ${label} order on ${t.epic}?`
        : `Close this ${label} position on ${t.epic} at market${isLive ? " (real money)" : ""}?`,
      confirmLabel: isOrder ? "Cancel order" : "Close position",
      onConfirm: async () => {
        setBusy(t.id);
        try {
          if (isOrder) await cancelWorkingOrder(t.id, account);
          else await closePosition(t.id, account);
          refreshTrades();
        } catch (e) {
          setError(e instanceof Error ? e.message : "Action failed.");
        } finally {
          setBusy(null);
        }
      },
    });
  }

  // A data-only source (Dukascopy history) has no account, positions or orders. Show
  // a plain "history only" note instead of a misleading paper account strip + book.
  // Deliberately NOT collapsible: the toolbar trade-toggle that would re-open the dock
  // is hidden for a data-only source, so a Close button here would strand it shut.
  const sized = dockHeight != null && !collapsed && !maximized;
  if (dataOnly) {
    return (
      <section className="pp">
        <nav className="pp-tabs">
          <span className="pp-dataonly-note">
            {brokerLabel(activeBroker)}: read-only data source, no trading.
          </span>
        </nav>
      </section>
    );
  }

  return (
    <section
      ref={sectionRef}
      className={`pp${collapsed ? " pp-collapsed" : ""}${sized ? " pp-sized" : ""}`}
      style={sized ? { height: clampDockHeight(dockHeight) } : undefined}
    >
      {!collapsed && !maximized && (
        <div
          className="pp-resize-handle"
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize dock"
          onPointerDown={startResize}
          onDoubleClick={resetDockHeight}
        />
      )}
      {!collapsed && (
        <>
          {/* Positions / Orders tabs with live counts. Window controls (maximize fills
              the chart view with the dock; close collapses it) ride at the far right. */}
          <nav className="pp-tabs">
            <TabButton label="Positions" count={positions.length} on={shownTab === "positions"} onClick={() => setTab("positions")} />
            <TabButton label="Orders" count={orders.length} on={shownTab === "orders"} onClick={() => setTab("orders")} />
            {hasHistory && (
              <TabButton label="History" count={0} on={shownTab === "history"} onClick={() => setTab("history")} />
            )}
            {allAccounts.hasAccounts && (
              <TabButton
                label="All accounts"
                count={allAccounts.count ?? 0}
                on={shownTab === "accounts"}
                onClick={() => setTab("accounts")}
              />
            )}
            <div className="pp-winctl">
              <Tooltip content={maximized ? "Restore dock" : "Maximize dock"}>
                <button
                  className="pp-iconbtn"
                  onClick={clickMaximize}
                  aria-pressed={maximized}
                >
                  {maximized ? <RestoreIcon /> : <MaximizeIcon />}
                </button>
              </Tooltip>
              <Tooltip content="Close book">
                <button
                  className="pp-iconbtn"
                  onClick={() => applyCollapsed(true)}
                >
                  <CloseIcon />
                </button>
              </Tooltip>
            </div>
          </nav>

          {/* The old "Pending changes" Apply/Discard bar lived here. Drag-staged
              edits now surface on the on-chart pill for the (auto-)selected trade,
              and confirmLineEdits=false still auto-applies via the effect below. */}

          {error && <div className="pp-error">{error}</div>}

          {shownTab === "accounts" ? (
            <AllAccountsPane
              data={allAccounts}
              active={account}
              trading={trading}
              onOpen={(acct, epic, dealId) => onOpenAccountPosition?.(acct, epic, dealId)}
            />
          ) : shownTab === "history" ? (
            <HistoryPane
              account={account}
              precisionFor={precisionFor}
              onJumpToEpic={onJumpToEpic}
              onSelectTrade={onSelectTrade}
            />
          ) : rows.length === 0 ? (
            <div className="pp-empty">
              {shownTab === "positions" ? "No open positions." : "No working orders."}
            </div>
          ) : (
            <div className="pp-table-wrap">
              <table className="pp-table">
                <thead>
                  <PositionsHead tab={shownTab} sort={sort} onSort={toggleSort} trailing={<th className="pp-c-act" />} />
                </thead>
                <tbody>
                  {groups == null ? sorted.map((t) => renderPosition(t, false)) : groups.flatMap((g) => {
                    // A lone position is a plain row; several under one symbol get a
                    // header row with the roll-up and (optionally folded) positions beneath.
                    if (g.positions.length < 2) return g.positions.map((t) => renderPosition(t, false));
                    const folded = collapsedGroups.has(g.epic);
                    const isFocused = focusedEpic != null && g.epic === focusedEpic;
                    const dir = g.side === "buy" ? "long" : g.side === "sell" ? "short" : "mixed";
                    const prec = precOf(g.epic);
                    const header = (
                      <Tooltip key={`group:${g.epic}`} asChild content={folded ? "Click to show positions" : "Click to hide positions"}>
                        <tr
                          className={`pp-row pp-group pp-dir-${dir}${isFocused ? " pp-focused" : ""}${folded ? " pp-folded" : ""}`}
                          onClick={() => toggleGroup(g.epic)}
                        >
                          {groupCells(
                            g,
                            <td className="pp-c-sym">
                              <button
                                className="pp-group-toggle"
                                aria-expanded={!folded}
                                aria-label={folded ? "Show positions" : "Hide positions"}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleGroup(g.epic);
                                }}
                              >
                                <span className="pp-group-chevron" aria-hidden="true">›</span>
                              </button>
                              {g.epic}
                              <span className="pp-group-count">{g.positions.length}</span>
                            </td>,
                            levelFmt(prec),
                          )}
                          <td className="pp-c-act" />
                        </tr>
                      </Tooltip>
                    );
                    return folded ? [header] : [header, ...g.positions.map((t) => renderPosition(t, true))];
                  })}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}


      {/* Account strip — sits BELOW the table (per request): collapse toggle + account
          identity on the left, TV's dense stat row on the right. Collapsed, the dock is
          just this bar and the stats compress to one live ticker line. */}
      <div className="pp-bar">
        {/* Account tabs — switch env (paper/demo/live) WITHIN the active broker
            without changing the workspace. Always shown, even for a single-account
            broker, so the active env always reads clearly. Each tab carries its own
            open/close chevron: the active tab's toggles the dock, an inactive tab's
            switches to that account and opens its book. */}
        {/* Broker identity — the env tabs switch WITHIN this broker, so its name
            reads once, to their left. Backend-reported real name when the broker
            provides one (MT5 → "Ava Trade Ltd (demo)"), static label otherwise. */}
        <span className="pp-acct-broker">{brokerLabel(activeBroker)}</span>
        <div className="pp-acct-tabs" role="tablist" aria-label="Account">
          {acctTabs.map((a) => {
            const isActive = a.key === account;
            const t = acctTier(a);
            // The book is on screen only for the active env while expanded; that's
            // the lone case the chevron points "down" (collapse). Every other tab
            // shows the "up" (open) affordance.
            const bookVisible = isActive && !collapsed;
            return (
              <Tooltip
                key={a.key}
                content={
                  bookVisible
                    ? `Collapse ${brokerLabel(a.broker)} · ${envLabel(a.env)} book`
                    : isActive
                      ? `Expand ${brokerLabel(a.broker)} · ${envLabel(a.env)} book`
                      : `Show ${brokerLabel(a.broker)} · ${envLabel(a.env)} book`
                }
              >
                <button
                  className={`pp-acct-tab ${t}${isActive ? " active" : ""}`}
                  role="tab"
                  aria-selected={isActive}
                  aria-expanded={bookVisible}
                  // The whole tab toggles its book: the active tab opens/closes the
                  // dock, an inactive tab switches to that account and opens it.
                  onClick={() => {
                    if (!isActive) onAccountChange?.(a.key);
                    applyCollapsed(isActive ? !collapsed : false);
                  }}
                >
                  <span className={`env-dot ${t}`} aria-hidden="true" />
                  {envLabel(a.env)}
                  <span className={`pp-chevron${bookVisible ? "" : " open"}`}>
                    <ChevronIcon />
                  </span>
                </button>
              </Tooltip>
            );
          })}
        </div>

        {collapsed ? (
          <div className="pp-ticker">
            <span className={`pp-ticker-pnl ${pnlTone}`}>
              {caret && <span className="pp-caret">{caret}</span>}
              {cash(Math.abs(pnl))} {cur}
            </span>
            <span className="pp-ticker-dot" />
            <span>
              {posCount} {posCount === 1 ? "position" : "positions"}
            </span>
            <span className="pp-ticker-dot" />
            <span>buffer {pct(marginBuffer)}</span>
          </div>
        ) : (
          <div className="pp-acct">
            <Stat
              label="Unrealized P&L"
              value={`${pnl >= 0 ? "" : "−"}${cash(Math.abs(pnl))} ${cur}`}
              tone={pnl > 0 ? "pos" : pnl < 0 ? "neg" : undefined}
              title="Open profit / loss across all positions, marked to live prices (broker-reported for live accounts)"
              {...bell("openPnl")}
            />
            <Stat
              label="Balance"
              value={money(balance)}
              title={
                isLive
                  ? "Account value reported by the broker (cash plus open P&L)"
                  : "Configured paper-trading cash balance"
              }
            />
            <Stat
              label="Equity"
              value={money(equity)}
              title="Account value = available margin + margin in use (cash plus open P&L). What the account is worth right now."
              {...bell("equity")}
            />
            <Stat
              label="Account margin"
              value={money(accountMargin)}
              title="Total deposit currently tied up by open positions: the sum of each position's MARGIN (broker figures for live accounts)"
            />
            <Stat
              label="Available"
              value={money(available)}
              title="Free margin available to open new positions (broker-reported for live accounts)"
              {...bell("available")}
            />
            <Stat
              label="Orders margin"
              value={money(ordersMargin)}
              title="Margin reserved by resting (not-yet-filled) working orders"
            />
            <Stat
              label="Margin buffer"
              value={pct(marginBuffer)}
              title={`Free margin as a share of equity (available ÷ equity). Higher = more headroom before a margin call.${marginCallNote}`}
            />
            <Stat
              label="Margin level"
              value={pct(marginLevel)}
              title={`Equity as a share of margin in use (equity ÷ account margin): Capital's 'CFD Margin %'. Falls toward 100% as risk rises.${marginCallNote}`}
              {...bell("marginLevel")}
            />
          </div>
        )}
      </div>
    </section>
  );
}

export function Stat({
  label,
  value,
  tone,
  title,
  onAlert,
  hasAlert,
  alertLabel,
}: {
  label: string;
  value: string;
  tone?: "pos" | "neg";
  title?: string;
  onAlert?: () => void;
  hasAlert?: boolean;
  alertLabel?: string;
}) {
  return (
    <Tooltip content={title}>
      <div className="pp-stat">
        <span className="pp-stat-label">
          {label}
          {onAlert && (
            <Tooltip content={hasAlert ? "Edit account alert" : "Add account alert"} asChild>
              <button
                type="button"
                className={`pp-stat-bell${hasAlert ? " on" : ""}`}
                aria-label={alertLabel ?? `Alert on ${label.toLowerCase()}`}
                onClick={(e) => {
                  e.stopPropagation();
                  onAlert();
                }}
              >
                <BellIcon filled={!!hasAlert} />
              </button>
            </Tooltip>
          )}
        </span>
        <span className={`pp-stat-val num${tone ? ` pp-${tone}` : ""}`}>{value}</span>
      </div>
    </Tooltip>
  );
}

function MoveRuleIcon() {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 12h14" />
      <path d="M13 6l6 6-6 6" />
    </svg>
  );
}

function BellIcon({ filled }: { filled: boolean }) {
  return (
    <svg
      width="11"
      height="11"
      viewBox="0 0 24 24"
      fill={filled ? "currentColor" : "none"}
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.7 21a2 2 0 0 1-3.4 0" />
    </svg>
  );
}

function TabButton({
  label,
  count,
  on,
  onClick,
}: {
  label: string;
  count: number;
  on: boolean;
  onClick: () => void;
}) {
  return (
    <button className={`pp-tab${on ? " on" : ""}`} onClick={onClick}>
      {label}
      {count > 0 && <span className="pp-count">{count}</span>}
    </button>
  );
}

// Eye (lines shown) / eye-with-slash (lines hidden) — toggles a trade's on-chart
// lines. Inherits colour from the button via currentColor.
function EyeIcon({ hidden }: { hidden: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true">
      <path
        d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="12" cy="12" r="3" fill="none" stroke="currentColor" strokeWidth="1.6" />
      {hidden && (
        <line
          x1="3"
          y1="21"
          x2="21"
          y2="3"
          stroke="currentColor"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}

function PencilIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <path
        d="M4 20h4L18.5 9.5a2.12 2.12 0 0 0-3-3L5 17v3z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}

// Chevron: a down-pointing V (collapse). Rotated 180° via `.open` to point up
// (expand) — the dock lives above the strip, so up = reveal, down = tuck away.
function ChevronIcon() {
  return (
    <svg viewBox="0 0 24 24" width="13" height="13" aria-hidden="true">
      <path
        d="M6 9l6 6 6-6"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <path
        d="M6 6l12 12M18 6L6 18"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

// Maximize: a plain frame (the dock about to fill the view).
function MaximizeIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <rect
        x="4"
        y="4"
        width="16"
        height="16"
        rx="1.5"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
      />
    </svg>
  );
}

// Restore: two offset corners (shrink back from full view).
function RestoreIcon() {
  return (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <path
        d="M8 8h8v8H8z"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinejoin="round"
      />
      <path
        d="M8 6.5h9.5V16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
        opacity="0.55"
      />
    </svg>
  );
}
