// Tiny observable for cross-component UI signals that don't belong in React
// state or props (matches the module-singleton idiom used elsewhere). Toolbar
// flips a signal; ChartCore reacts to it without prop-drilling through App.
//
// Signals defined HERE are genuinely GLOBAL (app-level modals / panels, one at a
// time, routed to the focused cell). Per-CHART state that used to live here
// (avwapAnchorMode, autoScale, selectedIndicator, legendHovered, legendHoverName,
// indicatorRemoved) moved onto ChartController so two cells don't cross-talk —
// the Signal class is exported for that.

import type { GhostPattern } from "./patternGhost";
import { claimSidePanel, registerSidePanel } from "./sidePanels";
import type { SidePanelId } from "./sidePanels";
import type { AlertInstance } from "./indicatorAlertInstance";
import type { TrendlineAlertLine } from "./indicators/trendlineMarks";
import type { AccountMetric } from "./alertsApi";

type Listener<T> = (value: T) => void;

export class Signal<T> {
  private listeners = new Set<Listener<T>>();
  value: T;
  constructor(initial: T) {
    this.value = initial;
  }
  set(value: T): void {
    this.value = value;
    this.listeners.forEach((l) => l(value));
  }
  subscribe(fn: Listener<T>): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}

// The candles copied by the pattern-overlay tool, waiting to be pasted, or null.
// GLOBAL on purpose (unlike the per-cell arming signals on ChartController): the
// whole point is to copy a shape on one chart and drop it on another — another
// cell, another instrument, another timeframe. Session-only; the ghosts it
// places are what persist.
export const patternClipboard = new Signal<GhostPattern | null>(null);

// Request to open the "create alert" modal, prefilled with a price. Set by the
// toolbar bell button (last price) and the chart's "+" axis menu (cursor price);
// the modal (in App) is the single creation path. null = closed.
export const alertModalRequest = new Signal<{ price: number } | null>(null);

// Request to open the alert EDIT modal for an existing alert (by overlay id). Set
// by a double-click on the alert line (ChartCore), a sidebar row double-click, and
// the row's pencil icon. The modal (in App) prefills from overlays.getAlert(id)
// and writes back via overlays.updateAlert. null = closed.
export const alertEditRequest = new Signal<{ id: string } | null>(null);

// Request to open the alert EDIT modal for a stored alert that is NOT necessarily on
// the focused chart — used by the alerts panel's all-symbols rows, which key off the
// stable saved id (the alert may be off-screen entirely). Unlike alertEditRequest
// (overlay-id, routed to the focused cell's overlays), this modal reads/writes
// localStorage directly (loadStoredAlert / updateStoredAlert / deleteStoredAlert) and
// bumps alertsChanged, so every cell + the engine reconcile. `precision` quantizes the
// saved level the same way the overlay path does. null = closed.
export const alertGlobalEditRequest = new Signal<
  { epic: string; savedId: string; precision: number } | null
>(null);

// Request to open the indicator alert modal: create (from an indicator's
// legend bell or menu) or edit (from the alerts panel). App renders it.
export interface IndicatorAlertDraft {
  epic: string;
  broker: string;
  precision: number;
  instance: AlertInstance;
  /** The pane's pin, else the chart's resolution (alertTimeframeOf). */
  chartTimeframe: string;
  link: { scope: string; instanceId: string };
  quoteOnly: boolean;
}
export type IndicatorAlertRequest =
  | { mode: "create"; draft: IndicatorAlertDraft }
  | { mode: "edit"; id: string };
export const indicatorAlertRequest = new Signal<IndicatorAlertRequest | null>(null);

// Request to open the account alert modal: create (from an account's balance
// panel) or edit (from the alerts panel). App renders it. Type-only import of
// AccountMetric below so this module adds no edge into alertsApi's module-init.
export type AccountAlertRequest =
  | { mode: "create"; account: string; metric: AccountMetric }
  | { mode: "edit"; id: string };
export const accountAlertRequest = new Signal<AccountAlertRequest | null>(null);

// Request to open the SL/TP proximity-warning dialog for one open position.
export interface PositionAlertRequest { account: string; epic: string; dealId: string; precision: number }
export const positionAlertRequest = new Signal<PositionAlertRequest | null>(null);

// Request to open the line alert modal: create (from a trendline's menu) or
// edit (from the alerts panel). App renders it.
export interface LineAlertDraft {
  epic: string;
  broker: string;
  precision: number;
  timeframe: string;
  line: TrendlineAlertLine;
  link: { scope: string; instanceId: string; lineKey: string };
}
export type LineAlertRequest =
  // `move` preselects "Then: Move SL / Move TP" in the modal (the Trendlines menu items).
  | { mode: "create"; draft: LineAlertDraft; move?: { field: "sl" | "tp" } }
  | { mode: "edit"; id: string };
export const lineAlertRequest = new Signal<LineAlertRequest | null>(null);

// A confirmation dialog request. Any destructive action that wants a "are you sure?"
// gate sets this with a message + an onConfirm callback; App renders one ConfirmDialog
// for it. The callback runs on confirm, then the dialog closes. null = closed. Carrying
// a closure through a signal is fine here — it's an in-memory app-level bus, same as the
// other modal-request signals.
export interface ConfirmRequest {
  title?: string;
  message: string;
  confirmLabel?: string; // default "Delete"
  cancelLabel?: string; // default "Cancel"
  // Optional key/value rows shown beneath the message (e.g. all the details of a
  // position about to be closed, with the realized P/L toned green/red).
  details?: Array<{ label: string; value: string; tone?: "pos" | "neg" }>;
  onConfirm: () => void;
  // Runs when the dialog is dismissed without confirming (Cancel, Escape, backdrop, CloseButton).
  onCancel?: () => void;
}
export const confirmRequest = new Signal<ConfirmRequest | null>(null);
export function requestConfirm(req: ConfirmRequest): void {
  // A request still open when another replaces it was never answered: treat
  // it as dismissed, or its onCancel (e.g. unlinking an indicator's alerts on
  // "Keep") would never run.
  const prev = confirmRequest.value;
  confirmRequest.set(req);
  if (prev && prev !== req) prev.onCancel?.();
}

// Request to open the "Save as default template" picker. Toolbar sets it with the
// current chart's symbol-agnostic indicators as candidates; App renders one modal.
// onConfirm gets the checked instance ids. null = closed.
export interface SaveDefaultTemplateRequest {
  candidates: Array<{ id: string; label: string; params: string }>;
  onConfirm: (selectedIds: string[]) => void;
}
export const saveDefaultTemplateRequest =
  new Signal<SaveDefaultTemplateRequest | null>(null);

// True while the alerts sidebar panel is open. Toggled by the toolbar bell's
// companion button; read by App to render the panel beside the chart.
export const alertsPanelOpen = new Signal<boolean>(false);

// True while the trading panel (order ticket + positions) is open. Toggled by the
// toolbar's trade button; read by App to render the panel beside the chart.
export const tradePanelOpen = new Signal<boolean>(false);

// True while the imported trade-list panel is open. Toggled by the toolbar's
// list button; read by App to dock the panel beside the chart area.
export const tradeListPanelOpen = new Signal<boolean>(false);

// True while the Screener panel is open (toolbar toggle; read by App).
export const screenerPanelOpen = new Signal<boolean>(false);

// True while the Assistant panel is open (toolbar toggle; read by App).
export const assistantPanelOpen = new Signal<boolean>(false);

/** Snapshots gallery modal (global, rendered by App). */
export const snapshotsGalleryOpen = new Signal<boolean>(false);

/** A scope's read-only snapshot view just changed (Unlock deleted its
 *  snapshotMeta). App/Toolbar subscribe to re-render their gating. */
export const snapshotViewChanged = new Signal<string>("");

// Bumped by every write of a picked-lines holder (the backtest config, an armed
// live snapshot, the screener draft) so each chart re-reads the dashed clones
// it draws for them (PickedLineClones). Unconditional: a bump is cheap.
export const pickedLinesChanged = new Signal<number>(0);

// Open positions + resting orders (paper env) as a unified TradeView[], kept
// fresh by a single shared poller (see trading.ts subscribeTrades). The trading
// panel AND every chart cell subscribe to this one signal so there's exactly one
// poll, fanned out — a cell draws only the trades whose epic matches its symbol.
import type { TradeView } from "./trading";
import type { StoredBacktestResult } from "./persist";
import type { SignalGlyph } from "./signalGlyphs";
import type { JournalTrade } from "./liveJournal";
export const tradesSignal = new Signal<TradeView[]>([]);

// Backtest run result published after a successful run OR restored on rehydrate
// (timeframe switch / reload). Set by BacktestButton (fresh run) and by
// rehydrateBacktest (restore); cleared when the run is dismissed. Carries the
// stored shape (no candles) — every consumer reads markers/trades/equity/summary,
// never candles, so a full or candle-stripped result works identically.
// Consumers (e.g., trades panel) subscribe to render backtest-specific UI.
export const backtestResultSignal = new Signal<StoredBacktestResult | null>(null);

// Monotonic count of SINGLE backtests that actually finished, bumped by
// BacktestButton right after it publishes the result. It exists because
// backtestResultSignal alone cannot answer "did a run just happen?": a rehydrate
// (timeframe/symbol switch, reload) republishes a stored result through the same
// signal, and object identity can't tell the two apart because even a fresh run
// publishes the JSON round-tripped copy read back out of storage (runAndRender
// returns loadBacktestResult's value). A rehydrate never bumps this, so a
// consumer that keys off the counter — PresetsTab, recording a preset's last run
// — sees only genuine runs, and only ones that completed while it was mounted.
// Sweeps and WFO return before the single-run publish and never bump it.
export const backtestRunCompletedSignal = new Signal<number>(0);

// Whether the on-chart backtest trading-period shading is shown (global display
// preference, seeded from device-local storage at startup). backtest.ts reads
// this to gate drawing and subscribes to redraw each chart's bands on change.
export const backtestPeriodsShownSignal = new Signal<boolean>(true);

// Whether strategy-declared viz regions (a coded module's chart_regions hook,
// e.g. BB Regime's squeeze windows) are shaded on the chart. Separate from the
// trading-period shading above so a run's many squeeze boxes can be hidden
// without losing the period bands. Same lifecycle: backtest.ts gates drawing
// on it and redraws on change; seeded from device-local storage at startup.
export const backtestRegionsShownSignal = new Signal<boolean>(true);

// Whether the on-chart trade markers (per-fill arrows + signal carets + aggregate
// pills) are drawn (global display preference, seeded from device-local storage at
// startup, default on). backtest.ts gates drawMarkers on this and subscribes to
// clear/redraw markers on change. Off leaves the equity curve, period shading, and
// trade-selection overlays untouched.
export const backtestMarkersShownSignal = new Signal<boolean>(true);

// Whether the equity curve sub-pane is drawn (global display preference, seeded
// from device-local storage at startup, default off). backtest.ts gates the
// equity pane on this (AND a known-timeframe flag) and subscribes to add/remove
// the pane on change.
export const backtestEquityShownSignal = new Signal<boolean>(false);

// The backtest trade index (row.i) currently highlighted, or null. Set by the
// trades panel row hover/click AND (Phase C Task 2) the chart's trade markers —
// whichever side the cursor is on drives the other side's highlight.
export const highlightTradeSignal = new Signal<number | null>(null);

// The backtest trade index (row.i) STICKILY selected by clicking a trades-panel
// row, or null. Distinct from the hover-driven highlightTradeSignal above: this
// persists across mouse movement and drives the (Phase 2 Task 2) windowed
// risk/reward zone overlay on the chart. Reset to null on a new run / clearBacktest.
export const selectedTradeSignal = new Signal<number | null>(null);

// The trade-review tour: step through one cohort of the ACTIVE backtest's
// trades (losses by default) to study each in context. Entered from the
// backtest panel's Review button, driven by TradeReviewCard (rendered once at
// App level). Each step publishes selectedTradeSignal (zone + scroll on the
// owning chart). null = no tour. Reset on result change / clearBacktest.
export interface TradeReviewState {
  cohort: "losses" | "wins" | "all";
  order: number[]; // trade indices into the active result, chronological
  pos: number; // current position within `order`
  drill: boolean; // steps first drill the chart into the run's native timeframe
  // A custom cohort's display name (e.g. a contrast bucket: "trend: down").
  // When set, `order` is that cohort rather than the `cohort` filter's output;
  // picking a standard cohort in the card clears it.
  label?: string;
}
export const tradeReviewSignal = new Signal<TradeReviewState | null>(null);

// One-shot request to drill the active backtest's chart to the run's native
// timeframe zoomed to [fromMs, toMs] — published by the review card (App level,
// no chart handle), consumed and nulled by the ChartCore cell whose chart owns
// the active result (chartOwnsActiveResult gate, mirroring the other
// active-result-gated subscriptions).
export const backtestDrillRequestSignal = new Signal<{
  resolution: string;
  fromMs: number;
  toMs: number;
} | null>(null);

// Masked (blind) chart-replay sessions live in their own module —
// lib/maskedReplay.ts — so lib/indicators can import the registry without
// pulling in this file's persist/trading/backtest graph.

// The aggregate-marker popover on a higher timeframe: the trades bucketed into
// one bar (a pill the cursor is over) plus the cursor's page position. Set by an
// aggregate pill's onMouseEnter (backtest.ts), cleared on leave / teardown; App
// renders one popover for it. Global + one-at-a-time (only one pill is hovered
// app-wide at a time), matching the modal-request idiom above — no per-cell
// gating needed. Carries the stored trade shape (plain data, no candles) plus
// each trade's index in the run's trades array (its run-sequence number).
export const backtestClusterHoverSignal = new Signal<
  {
    trades: { trade: StoredBacktestResult["trades"][number]; index: number }[];
    x: number;
    y: number;
  } | null
>(null);

// The LIVE exit-cluster popover: journaled closes bucketed into one bar (a coarse-
// timeframe live pill the cursor is over) plus the cursor's page position. The live
// analog of backtestClusterHoverSignal — set by a live exit pill's onMouseEnter
// (TradeExitAggMarkers), cleared on leave / teardown; App renders one popover for
// it. Same global one-at-a-time idiom. Carries journal exits (no drill-in target).
export const liveExitClusterHoverSignal = new Signal<
  { exits: JournalTrade[]; x: number; y: number } | null
>(null);

// The signal-candle popover: the glyph the cursor is over (its passing-rule terms
// + header data) plus the cursor's page position. Set by a signal glyph's
// onMouseEnter (backtest.ts), cleared on leave / teardown; App renders one popover
// for it. Same global one-at-a-time idiom as the cluster popover above.
export const backtestSignalHoverSignal = new Signal<
  { glyph: SignalGlyph; x: number; y: number } | null
>(null);

// The LIVE trade-marker label popover: an on-chart entry/exit marker is now a
// compact arrow glyph (tradeMarkers.ts, MARKER_OVERLAY style "live"); its full
// label ("Long 100 @ 72.28" / exit P&L) is a DOM pill shown only while the glyph
// is hovered, so the always-on furniture never covers candles. Set by the glyph's
// onMouseEnter with the cursor's page position + win (for entry-blue/win-green/
// loss-red colouring), cleared on leave / teardown; App renders one pill for it.
// Same global one-at-a-time idiom as the popovers above.
// `tradeId` is set while hovering an ENTRY marker (open position) — ChartCore's
// click handlers read it to select the trade / open its editor and to treat the
// click as on-a-marker rather than empty space; exit markers leave it unset.
export const tradeMarkerHoverSignal = new Signal<
  { label: string; win: boolean | null; x: number; y: number; tradeId?: string } | null
>(null);

// A one-shot "scroll the chart to this trade" request (row.i, or null = no-op),
// set by the trades panel row's onClick. The chart (backtest.ts runAndRender)
// subscribes and pans/zooms to the trade's entry↔exit span — a second signal
// rather than threading a chart handle into the panel, since the panel has no
// direct reference to the per-cell chart instance.
export const focusTradeSignal = new Signal<number | null>(null);

// Pending (un-applied) line drags, keyed by trade id (deal_id or order_id). A
// drag writes the new level here; the panel shows a combined Apply/Cancel; chart
// lines render the pending value merged over the server value so the 3s poll
// can't snap a dragged line back. Cleared on Apply/Cancel.
// A field may be set to `null` to MEAN "remove this level" (e.g. toggling a
// position's stop off while editing in the ticket); `undefined` means "no pending
// change, use the server value". Readers must merge by presence, not `??`.
export interface PendingEdit {
  price?: number | null;
  stop?: number | null;
  takeProfit?: number | null;
  expiresAt?: number | null;
}
export const pendingEditsSignal = new Signal<Record<string, PendingEdit>>({});

// The trade (position or resting order) currently being edited in the order
// ticket. Set by clicking a row in PositionsPanel; the ticket replaces its
// new-order form with an edit form pre-filled from this trade (looked up across
// ALL epics, so it works even when the clicked row's instrument isn't the chart
// symbol). null = not editing.
export const editTradeSignal = new Signal<string | null>(null);
// Which tab the edit ticket opens on for one trade (the row bell asks for
// Alerts, the move marker for Automation). The ticket consumes and clears it.
export type EditTicketTab = "position" | "automation" | "alerts";
export const editTicketTabSignal = new Signal<{ id: string; tab: EditTicketTab } | null>(null);

// Mirrors settings.trading.confirmLineEdits so the chart — which doesn't receive the
// settings prop — can decide what a line drag does: in confirm mode a drag SELECTS
// its trade (so the on-chart pill + edit ticket appear with Apply/Discard); in
// no-confirm mode it leaves selection alone so the dock's auto-apply effect commits
// the drag at once (selecting would mark it editId and exclude it from that effect).
// Set by App from the live settings.
export const confirmLineEditsSignal = new Signal<boolean>(true);

// True while the user is actively dragging a trade line on the chart. In no-confirm
// mode the dock auto-applies staged drags; this pauses that until the drag ENDS, so
// a live drag doesn't fire one broker write per pixel. Set by ChartCore's manual
// line drag; read by PositionsPanel's auto-apply effect.
export const draggingLineSignal = new Signal<boolean>(false);

// Per-trade chart-line UI state, driven by BOTH the positions panel and the chart:
//   hidden   — trade ids whose lines the user toggled off (the row's eye icon).
//   hovered  — the trade id under the cursor (a panel row OR a chart line), if any.
//   selected — the trade id click-selected (sticky until cleared), if any.
// A hidden trade's lines are skipped on the chart UNLESS it's hovered OR selected
// (either temporarily reveals them). Hover renders the lines emphasised (dashed,
// thicker); selection renders them solid (a stronger, sticky emphasis). Hovering
// or selecting a chart line mirrors onto the dock row and vice-versa, so the two
// views stay in lockstep. There is at most one selected trade app-wide.
// Which of a selected trade's lines is the ACTIVE one — only that line's pill shows
// on the chart, and a drag makes the dragged line active so Apply/Discard land on it.
export type TradeLineField = "price" | "stop" | "tp";
export interface TradeLineUi {
  hidden: string[];
  hovered: string | null;
  selected: string | null;
  selectedField: TradeLineField | null;
}
export const tradeLineUiSignal = new Signal<TradeLineUi>({
  hidden: [],
  hovered: null,
  selected: null,
  selectedField: null,
});

export function toggleTradeHidden(id: string): void {
  const cur = tradeLineUiSignal.value;
  const willHide = !cur.hidden.includes(id);
  const hidden = willHide
    ? [...cur.hidden, id]
    : cur.hidden.filter((x) => x !== id);
  // When hiding, also drop this trade from `hovered`: the eye click happens while
  // the cursor is over the row, and the hover-reveal rule would otherwise keep the
  // lines on screen — making the hide look like a no-op.
  const hovered = willHide && cur.hovered === id ? null : cur.hovered;
  tradeLineUiSignal.set({ ...cur, hidden, hovered });
  // Hiding the selected trade also deselects it — routed through setTradeSelected so
  // edit mode clears in lockstep (selection is the single writer of editTradeSignal).
  if (willHide && cur.selected === id) setTradeSelected(null);
}
// Drop a single staged field (e.g. the dragged line's Discard) — clearing the whole
// trade's pending only if that was the last staged field.
export function discardPendingField(id: string, key: "price" | "stop" | "takeProfit"): void {
  const cur = pendingEditsSignal.value;
  const entry = cur[id];
  if (!entry || !(key in entry)) return;
  const next = { ...entry };
  delete next[key];
  const all = { ...cur };
  if (Object.keys(next).length === 0) delete all[id];
  else all[id] = next;
  pendingEditsSignal.set(all);
}
export function setTradeHovered(id: string | null): void {
  if (tradeLineUiSignal.value.hovered === id) return;
  tradeLineUiSignal.set({ ...tradeLineUiSignal.value, hovered: id });
}
// Drop a trade's staged (un-applied) drag edits. Exported so the chart pill's
// Discard and the Esc handler can clear them too.
export function discardPendingEdit(id: string): void {
  const cur = pendingEditsSignal.value;
  if (!(id in cur)) return;
  const next = { ...cur };
  delete next[id];
  pendingEditsSignal.set(next);
}
// Selecting a trade is the SINGLE source of truth for "which trade is active": it
// also loads that trade into the order ticket's edit mode (editTradeSignal) and
// reveals the trading panel, so the chart pill, the dock row, and the ticket all
// track one selection. THIS is the only function that writes editTradeSignal — every
// other edit-mode entry/exit routes through here so the two never desync. Switching
// away from a trade with un-applied DRAG edits discards them (never confirmed) — the
// per-switch discard the old dock "Pending changes" bar used to do. Selecting opens
// the trading panel (edit mode); DEselecting closes it (since with single-select a
// deselect means no trade is active — the panel has nothing to edit).
// openPanel = false: visual-only select (highlight + pill) without opening the edit
// ticket. Used by chart-line single-click so the panel is only opened on double-click.
// Deselect (id == null) always closes the panel regardless of this flag.
export function setTradeSelected(id: string | null, field: TradeLineField = "price", openPanel = true): void {
  const cur = tradeLineUiSignal.value;
  const nextField = id ? field : null;
  if (cur.selected === id && cur.selectedField === nextField) return;
  const idChanged = cur.selected !== id;
  if (cur.selected && idChanged) discardPendingEdit(cur.selected);
  tradeLineUiSignal.set({ ...cur, selected: id, selectedField: nextField });
  // Edit-mode + panel only follow the TRADE, not the per-line focus. Selecting opens
  // the panel (unless openPanel=false); deselecting always closes it.
  if (idChanged) {
    editTradeSignal.set(id);
    if (id == null) tradePanelOpen.set(false);
    else if (openPanel) openSidePanelSignal(tradePanelOpen, "trade");
  }
}
// Dock-row single click: selects/deselects the whole trade (its entry line's pill
// shows) without opening the edit ticket; a row double-click opens it. Like a chart
// line click, clicking the selected trade keeps its open ticket open.
export function toggleTradeSelected(id: string): void {
  const cur = tradeLineUiSignal.value;
  if (cur.selected === id) {
    if (!tradePanelOpen.value) setTradeSelected(null);
  } else setTradeSelected(id, "price", false);
}
// Chart line click — focuses THAT line (its pill shows); clicking the already-active
// line clears the whole selection, except while this trade's edit ticket is open:
// the ticket closes only via its own Cancel/Escape, so the click keeps it. Pass
// openPanel=false for single-click (highlight only); double-click uses the default
// (true) to open the edit ticket.
export function selectTradeLine(id: string, field: TradeLineField, openPanel = true): void {
  const cur = tradeLineUiSignal.value;
  if (cur.selected === id && cur.selectedField === field) {
    if (!tradePanelOpen.value) setTradeSelected(null);
  } else setTradeSelected(id, field, openPanel);
}
// Double-click-to-edit: force the panel open regardless of current selection state.
// A dblclick is preceded by two clicks (which may have toggled selection back and
// forth), so we can't rely on the current state — unconditionally set selected + open.
export function openTradeEditor(id: string, field: TradeLineField, tab?: EditTicketTab): void {
  if (tab) editTicketTabSignal.set({ id, tab });
  setTradeSelected(id, field, true);
  // Force open even if setTradeSelected's early-return or openPanel=false left it closed.
  editTradeSignal.set(id);
  openSidePanelSignal(tradePanelOpen, "trade");
}

// A new order being STAGED on the chart before submit (limit orders always; a
// market order only when the user opts in). Its lines are draggable to set the
// levels; Submit commits, Cancel discards. App-level so the ticket (which submits)
// and the chart drawer (which draws + drags the draft lines) share one draft.
export interface DraftOrder {
  epic: string;
  side: "buy" | "sell";
  quantity: number;
  type: "market" | "limit";
  price: number | null; // entry/limit level (limit only; null for a market draft)
  stop: number | null;
  takeProfit: number | null;
  expiresAt: number | null; // good-till-date, epoch ms; null = Good-Till-Cancelled
}
export const draftOrderSignal = new Signal<DraftOrder | null>(null);

// Stage a new LIMIT order from the chart (the price-axis "+" menu's Buy/Sell limit
// items) and open the ticket at the clicked level. Clears any in-progress edit
// first — otherwise the ticket, sitting in edit mode, ignores the injected draft
// (its maintenance effect bails on editId) and the action silently does nothing.
// The draft is set BEFORE opening so a fresh ticket mount reads a populated value.
export function stageChartOrder(o: { epic: string; side: "buy" | "sell"; price: number }): void {
  setTradeSelected(null);
  draftOrderSignal.set({
    epic: o.epic,
    side: o.side,
    quantity: 1,
    type: "limit",
    price: o.price,
    stop: null,
    takeProfit: null,
    expiresAt: null,
  });
  openSidePanelSignal(tradePanelOpen, "trade");
}

// Request to open the app Settings modal. Set by the toolbar gear button, the
// chart's right-click context menu, and deep links (the alert modal's
// "notification settings" shortcut); read by App, which owns the modal.
// `settingsRequestTab` rides alongside: the tab the modal should open on, or
// null for the default.
export const settingsRequest = new Signal<number>(0);
export const settingsRequestTab = new Signal<string | null>(null);
export function openSettings(tab?: string): void {
  settingsRequestTab.set(tab ?? null);
  settingsRequest.set(settingsRequest.value + 1);
}

// Request to open the Backtest settings modal. Set by the ⚙ gear next to the
// Backtest button; read by App, which owns the modal.
export const backtestSettingsRequest = new Signal<number>(0);
export function openBacktestSettings(): void {
  backtestSettingsRequest.set(backtestSettingsRequest.value + 1);
}

// Bumped when the settings modal's "Run backtest" is clicked (after saving the
// config as last-used) — BacktestButton owns the actual fetch/run logic and its
// own running/summary/error state, so this just re-triggers the same ▶ Backtest
// action rather than duplicating it here.
export const backtestRunRequest = new Signal<number>(0);
export function requestBacktestRun(): void {
  backtestRunRequest.set(backtestRunRequest.value + 1);
}

// True while a backtest run is in flight (BacktestButton.run owns the state and
// publishes it here). The settings modal disables its "Run backtest" button off
// this — the run guard already dropped mid-run clicks silently; this makes the
// button LOOK unavailable too.
export const backtestRunningSignal = new Signal<boolean>(false);

// Live progress for the in-flight run: the download phase mirrors the server's
// candle-cache backfill walk, the simulate phase the engine's bar loop. Owned
// by lib/backtestProgress.ts's poller; BacktestPanel renders it. Null when no
// run is in flight or no progress info is available (progress is cosmetic).
export type BacktestProgress = {
  phase: "download" | "simulate";
  // Display-ready in both phases: the backfill's own label for download, the
  // poller's stage translation ("Simulating", "Running cost sensitivity", …)
  // for simulate. Consumers render it verbatim.
  label: string;
  pct: number | null;
  etaS: number | null;
};
export const backtestProgressSignal = new Signal<BacktestProgress | null>(null);

// True while the (unpinned) backtest overlay is slid off-screen. Lives here —
// not in panel state — so the toolbar/App can reveal a hidden panel instead of
// closing/reopening it. Reset by the panel on unmount.
export const backtestPanelHiddenSignal = new Signal<boolean>(false);

// True while the backtest panel is docked open. App owns the state (it is
// component state there); this mirror lets the toolbar's Backtest button show
// the same "open" mark as the other side-panel toggles.
export const backtestPanelOpenSignal = new Signal<boolean>(false);

// The current stall-window label for the active run (backtest/sweep/WFO), or
// null when idle or when a moving progress bar has taken over. Set in
// BacktestButton's run handler; read by the result panels. Values are stage keys
// (see lib/progressLabels.ts).
export const progressStageSignal = new Signal<string | null>(null);

// Wall-clock duration (ms) of the last run that COMPLETED this session, one
// per mode so a backtest run never stomps the sweep's number (or vice versa).
// BacktestButton clears the relevant one at run start and writes it only on a
// successful finish — errors and cancels leave it null so no stale duration
// lingers. Session-only by design: re-attached sweeps (started before this
// page load) have no client start time and simply show nothing.
export const backtestDurationSignal = new Signal<number | null>(null);
export const sweepDurationSignal = new Signal<number | null>(null);
export const wfoDurationSignal = new Signal<number | null>(null);

// Bumped when the results pane's clear (✕) is clicked. Like the run request,
// BacktestButton owns the chart-side teardown (it has the chart/controller/epic),
// so the results pane just asks for a clear rather than duplicating that logic.
export const backtestClearRequest = new Signal<number>(0);
export function requestBacktestClear(): void {
  backtestClearRequest.set(backtestClearRequest.value + 1);
}

// Transient run error published by BacktestButton so the results pane can show
// it alongside the summary — it used to render next to the toolbar button. Reset
// on symbol/timeframe change. Insufficient warm-up used to ride alongside as a
// non-blocking warning; it aborts the run now, so an error is the only message.
export const backtestMessagesSignal = new Signal<{ error: string | null }>({
  error: null,
});

// Parameter-sweep wiring (Task 10). The modal owns the axes (session-only —
// never persisted) and writes them here before bumping backtestRunRequest;
// BacktestButton.run() reads them to decide whether to branch into runSweep
// instead of a normal single run. Kept as a plain module import (not React
// state) for the same reason the other backtest signals are: the modal and
// the button are siblings under App, not parent/child.
import type { SweepAxis, SweepCombo } from "./sweep";
import type { SweepTarget } from "../api";
import { PREFIX, load, saveLocal } from "./persist/core";
export const sweepAxesSignal = new Signal<SweepAxis[]>([]);

// Random-search one-shot combo override. In Grid mode this stays null and the
// runner enumerates the full grid; in Random mode the modal samples N combos
// from the materialized axes and publishes them here right before bumping the
// run request. BacktestButton reads it at the top of the sweep branch and
// clears it (one-shot, like holdoutEvalSignal), passing it to runSweep as
// combosOverride. Session-only, never persisted (like sweepAxesSignal).
export const sweepCombosOverrideSignal = new Signal<SweepCombo[] | null>(null);

// Holdout ("lockbox") one-shot evaluate flag. Normally every run clamps its `to`
// bound to the training span, leaving the reserved tail untouched. When the modal
// fires an explicit "Evaluate on holdout", it sets this true right before bumping
// the run request; BacktestButton.run() reads it to run over the holdout tail
// instead (skipping the training clamp), then resets it — so the very next run is
// a normal clamped one again. Session-only, never persisted (like sweepAxesSignal).
export const holdoutEvalSignal = new Signal<boolean>(false);

// Bumped (monotonic counter) every time a completed sweep is archived
// server-side — by the live run (BacktestButton) and by a re-attach
// (lib/sweepResume.ts), each AFTER saveSweepArchive resolves. The settings
// modal's past-sweeps picker keys its fetch effect on this so a sweep that
// finishes while the section is open shows up without a reopen. Session-only.
export const sweepArchivedSignal = new Signal<number>(0);

// Live sweep progress + landed rows, published by BacktestButton as chunks
// come back; the modal renders <SweepResults> off this. Null = no sweep run
// in flight / completed this session.
export interface SweepRunState {
  rows: import("../api").SweepRow[];
  done: number;
  total: number;
  running: boolean;
  error?: string;
  // Set when the user hit Cancel (as opposed to a real chunk failure) — the
  // modal shows a neutral note instead of the red error box.
  cancelled?: boolean;
  // Backend pace estimate from the latest poll (null until the first combo
  // lands); the progress bar ticks it down locally between polls.
  etaSeconds?: number | null;
  // Client clock (performance.now() ms) when THIS run started, for the live
  // elapsed readout. Absent on re-attached sweeps (started before this page
  // load), which show only the ETA.
  startedAt?: number;
}
export const sweepStateSignal = new Signal<SweepRunState | null>(null);

// Bumped by the modal's Cancel button AND its unmount cleanup; BacktestButton
// holds the AbortController for the in-flight sweep and aborts it on the next
// tick after this changes.
export const sweepCancelRequest = new Signal<number>(0);
// Bumped by the modal's "Cancel backtest" button (Backtest mode only).
// BacktestButton holds the run's AbortController: it aborts the in-flight
// fetch (download or POST) and best-effort cancels the server engine via
// POST /api/backtest/cancel/{progressId}. No detach variant — a single run
// has no resumable server job, so cancel always means stop.
export const backtestCancelRequest = new Signal<number>(0);
export function requestBacktestCancel(): void {
  backtestCancelRequest.set(backtestCancelRequest.value + 1);
}
// Whether the pending abort should ALSO kill the server-side job. A closed modal
// (detach) sets this false so the job keeps running and a reload can re-attach;
// the explicit "Cancel sweep" button sets it true to stop the job outright.
// Read by runSweep via BacktestButton's shouldCancelServer callback, so it must
// be set BEFORE the counter bump that triggers the abort. A plain holder (not a
// Signal) because nothing subscribes to it: it's read at abort time.
export const sweepCancelServer = { value: true };
export function requestSweepCancel(server: boolean = true): void {
  sweepCancelServer.value = server;
  sweepCancelRequest.set(sweepCancelRequest.value + 1);
}

// Live walk-forward progress + streamed winner rows, published by BacktestButton
// as the job advances; the modal renders the WFO results off this. Null = no WFO
// run in flight / completed this session. (Mirrors SweepRunState.)
export interface WfoRunState {
  phase: "grid" | "test" | "aggregate" | "done";
  done: number; total: number;
  running: boolean;
  cancelled?: boolean;
  error?: string;
  etaSeconds?: number | null;
  foldRows: import("../api").WfoFoldRow[];
  result: import("../api").WfoResult | null;
  jobId?: string;
  startedAt?: number;
}
export const wfoStateSignal = new Signal<WfoRunState | null>(null);
// Modal -> BacktestButton handoff (one-shot request payload, cleared by the consumer):
export const wfoRequestSignal = new Signal<import("../api").WalkForwardPayload | null>(null);
// Bumped by the modal's Cancel button AND its unmount cleanup; the runner holds the
// AbortController and aborts on the next tick (mirrors sweepCancelRequest).
export const wfoCancelRequest = new Signal<number>(0);
// Whether the pending abort should ALSO kill the server-side job (see sweepCancelServer).
export const wfoCancelServer = { value: true };
export function requestWfoCancel(server = true): void { wfoCancelServer.value = server; wfoCancelRequest.set(wfoCancelRequest.value + 1); }
// Chart toggles (mirror backtestEquityShownSignal idiom):
export const wfoEquityShownSignal = new Signal<boolean>(true);
export const wfoBandsShownSignal = new Signal<boolean>(true);
export const wfoEquityCompoundedSignal = new Signal<boolean>(true);
// Modal -> BacktestButton: re-render a different scheme's stitched OOS equity +
// fold bands on the active chart. The modal owns the scheme picker but not the
// chart, so switching schemes bumps this; BacktestButton re-renders from its
// stored last WFO result. Mirrors the wfoRequestSignal handoff idiom.
export const wfoRenderRequest = new Signal<{ schemeIndex: number } | null>(null);

// Where a sweep runs (local backend vs remote compute). Global preference,
// device-local (never mirrored), seeded from storage at startup and defaulting
// to "local". The compute-target dropdown writes it via saveSweepTarget; the
// sweep runner reads sweepTargetSignal.value at submit time.
function loadSweepTarget(): SweepTarget {
  return load<SweepTarget>(`${PREFIX}.sweepTarget`, "local") === "remote" ? "remote" : "local";
}
export function saveSweepTarget(t: SweepTarget): void {
  saveLocal(`${PREFIX}.sweepTarget`, t);
}
// NOTE — this is a MODULE-SCOPE read of persist/core's PREFIX/load, and it is
// only safe because persist/core never imports back into this module (or into
// anything that does). Give core such a back-edge and signals.ts joins an import
// cycle with it: whichever member evaluates first sees the other's bindings in
// the TDZ, and this line throws "Cannot access 'PREFIX' before initialization" at
// boot — a white screen, not a caught error. See persist/core's alert-router
// registration comment, and lib/moduleInitOrder.test.ts.
export const sweepTargetSignal = new Signal<SweepTarget>(loadSweepTarget());

// Managed-compute host lifecycle state, polled by the sweep settings modal while
// it's open and read by BacktestButton at submit time to block a remote sweep
// when the host isn't ready. "unknown" until the first poll lands; "unconfigured"
// on Fly-era installs without EC2 lifecycle env vars (no host to manage, submit
// proceeds as before).
export type ComputeHostUiState = "unknown" | "unconfigured" | "stopped" | "booting" | "ready";
export const computeHostStateSignal = new Signal<ComputeHostUiState>("unknown");
// Sweep jobs the remote host reports running now. Read by the toolbar Stop
// button so its confirm can warn "a sweep is running" even for a sweep started
// from another tab or a detached run.
export const computeHostJobsSignal = new Signal<number>(0);

// Keep the compute-target preference in lockstep with the host lifecycle: when
// the host is ON ("ready") default to "remote", and when it's off ("stopped")
// snap back to "local". Only "ready"/"stopped" drive this — transient states
// ("unknown"/"booting"/"unconfigured") leave the current choice untouched. The
// user can still override the dropdown afterwards; the next host state change
// re-asserts the matching default.
computeHostStateSignal.subscribe((state) => {
  const desired: SweepTarget | null =
    state === "ready" ? "remote" : state === "stopped" ? "local" : null;
  if (desired && sweepTargetSignal.value !== desired) {
    sweepTargetSignal.set(desired);
    saveSweepTarget(desired);
  }
});


// Transient notice shown when selecting a trade row can't navigate the chart to
// it — the trade predates the history reachable at the current timeframe (a fine
// timeframe whose loaded/pageable window doesn't reach that far back). Set by the
// selection subscription in backtest.ts after an on-demand page-back fails to
// cover the trade; cleared on the next selection. Null = no notice.
export const backtestSelectNoticeSignal = new Signal<string | null>(null);

// Bumped (monotonic counter) whenever the alert set changes — a price alert is
// created, deleted, or dragged (live list), OR a new alert fires (history list).
// The alerts sidebar subscribes and re-reads overlays.getAlerts() / the persisted
// history. A counter rather than a payload: subscribers always re-pull the source
// of truth, so the only thing that matters is "something changed".
export const alertsChanged = new Signal<number>(0);
export function bumpAlerts(): void {
  alertsChanged.set(alertsChanged.value + 1);
}

// Fired every time a price alert FIRES, carrying the epic. App subscribes to
// badge the (non-active) tabs showing that epic. A fresh object per fire, so
// back-to-back fires for the same epic still notify. null = nothing fired yet.
export const alertFired = new Signal<{ epic: string } | null>(null);

// Navigation handler for "jump to the chart of the alert that just fired",
// registered by App (it owns tabs) and called by the alert engine's toast /
// banner click handlers. A plain holder, not a Signal — it's called, not
// observed (same idiom as sweepCancelServer above).
export const alertNavHandler: {
  current: ((epic: string, savedId: string, precision: number, broker?: string) => void) | null;
} = { current: null };

// Request to open the symbol-search modal. The modal itself lives in Toolbar
// (local state); App sets this when opening a fresh tab (the new tab starts
// empty and immediately prompts for a symbol, TradingView-style). Bumped counter
// rather than a payload — the only thing that matters is "open it now".
export const symbolSearchRequest = new Signal<number>(0);
export function requestSymbolSearch(): void {
  symbolSearchCancel.current = null;
  symbolSearchRequest.set(symbolSearchRequest.value + 1);
}

// Run once when the modal opened by THIS request closes without a pick (the
// new-tab flow discards its placeholder tab). A pick, or any later request,
// drops it. The modal hosts read it via takeSymbolSearchCancel.
export const symbolSearchCancel: { current: (() => void) | null } = { current: null };
export function requestSymbolSearchOrCancel(onCancel: () => void): void {
  requestSymbolSearch();
  symbolSearchCancel.current = onCancel;
}
export function takeSymbolSearchCancel(): (() => void) | null {
  const fn = symbolSearchCancel.current;
  symbolSearchCancel.current = null;
  return fn;
}

// True while the Live trading panel is open. Toggled by the toolbar's live
// button; read by App to render the panel beside the chart. Distinct surface
// from the backtest so "testing" is never confused with "trading real money".
export const livePanelOpen = new Signal<boolean>(false);
export function openLivePanel(): void {
  openSidePanelSignal(livePanelOpen, "live");
}

// Only one right-docked side panel may be open at a time (see lib/sidePanels.ts):
// opening one closes the rest. These five panels are plain signals, so they share
// one open helper; the backtest panel (App state) and the pattern panel (its own
// store) register themselves the same way.
function openSidePanelSignal(sig: Signal<boolean>, id: SidePanelId): void {
  claimSidePanel(id);
  sig.set(true);
}
registerSidePanel("alerts", () => alertsPanelOpen.set(false));
registerSidePanel("trade", () => tradePanelOpen.set(false));
registerSidePanel("tradeList", () => tradeListPanelOpen.set(false));
registerSidePanel("live", () => livePanelOpen.set(false));
registerSidePanel("screener", () => screenerPanelOpen.set(false));
registerSidePanel("assistant", () => assistantPanelOpen.set(false));

/** Open-only: opens the trade list (the positions dock) and never closes it. */
export function openTradeListPanel(): void {
  openSidePanelSignal(tradeListPanelOpen, "tradeList");
}

/** Toolbar toggles: flipping a closed panel open claims the dock from the others. */
export function toggleSidePanel(id: "alerts" | "trade" | "tradeList" | "live" | "screener" | "assistant"): void {
  const sig =
    id === "alerts" ? alertsPanelOpen
    : id === "trade" ? tradePanelOpen
    : id === "tradeList" ? tradeListPanelOpen
    : id === "screener" ? screenerPanelOpen
    : id === "assistant" ? assistantPanelOpen
    : livePanelOpen;
  if (sig.value) sig.set(false);
  else openSidePanelSignal(sig, id);
}

// "Go live →" from the backtest modal: carries a COPY of the current backtest
// config to seed the Live panel's draft (spec: arm snapshots a copy — editing
// the backtest later never touches a running strategy). null = no pending seed.
import type { BacktestConfig } from "./backtestConfig";
export const goLiveRequest = new Signal<BacktestConfig | null>(null);
export function requestGoLive(cfg: BacktestConfig): void {
  goLiveRequest.set(structuredClone(cfg));
  openLivePanel();
}

// The live, in-progress backtest panel config, published by the docked backtest
// panel so the chart's rule-proximity heatmap tracks edits as they happen. null
// when the panel is closed — consumers fall back to the persisted last-used
// config. This is view wiring only; the panel remains the source of truth.
export const backtestConfigLive = new Signal<BacktestConfig | null>(null);

// Bumped whenever the persisted backtest strategy setup changes outside React
// state — saveBacktestLastUsed (panel close, agent bridge backtest.config.set)
// and saveCodedCfg's "backtest" set (param edits, preset restores). The chart's
// strategy-overlay sync (useStrategyOverlaySync) listens so the managed band
// retunes no matter which surface wrote the change.
export const backtestStrategySetupChanged = new Signal<number>(0);

// Request to open the per-indicator settings modal (TradingView-style gear). Set
// by the indicator legend's gear icon (ChartCore's OnTooltipIconClick handler);
// the modal (in App) reads/writes the live indicator via overrideIndicator.
export const indicatorSettingsRequest = new Signal<{
  paneId: string;
  name: string;
} | null>(null);

// Request to open the TradingView-style drawing settings modal for an overlay
// drawing (by id). Set by the drawing's right-click "Settings…" menu item and a
// double-click on the drawing. The modal (in App, routed to the focused cell's
// OverlayManager) reads/writes the live overlay. null = closed.
export const drawingSettingsRequest = new Signal<{ id: string } | null>(null);

// Open the drawing context menu for a drawing at a page point. The mobile
// selection handle sets it; each DrawingContextMenu answers only for a drawing
// its own chart holds. Fire-and-forget, so it never needs resetting.
export const drawingMenuRequest = new Signal<{ id: string; x: number; y: number } | null>(null);

// Open the chart's own context menu (Paste, Copy timestamp, price actions) on a
// phone, where no right-click exists. The mobile crosshair handle sets it: x/y
// is the crosshair's page point (the price and time the menu acts on), menuX/Y
// where the menu opens. Each ChartCore answers only for its own chart.
export const chartMenuRequest = new Signal<{
  chart: unknown;
  x: number;
  y: number;
  menuX: number;
  menuY: number;
} | null>(null);

// Bumped when an indicator's own-canvas overlay (e.g. the Slope's on-chart MA
// curves, drawn outside klinecharts) needs an immediate repaint after a settings
// change. ChartCore subscribes and re-runs its redraw loop. Without this the
// overlay only refreshes on the 1s tick / next scroll.
export const indicatorOverlayRepaint = new Signal<number>(0);
export function requestIndicatorOverlayRepaint(): void {
  indicatorOverlayRepaint.set(indicatorOverlayRepaint.value + 1);
}
