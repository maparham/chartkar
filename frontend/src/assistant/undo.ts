// Runs one assistant tool call and, for writes, captures what "Undo this
// turn" needs BEFORE the forward call. Registry tools go through invokeAction,
// the same handlers the toolbar and the MCP bridge use, so persistence and
// alert sync are unchanged.
import { ActionError, invokeAction, type ActionContext } from "../agent/registry";
import { focusedChart, agentPeriod } from "../agent/actions/chart";
import { focusedDrawings } from "../agent/actions/drawings";
import { liveExprInstances, getIndicatorsByPane } from "../lib/indicators";
import { loadIndicatorConfigs } from "../lib/persist/artifacts";
import { tfSeconds } from "../lib/expr/catalog";
import { toast } from "../lib/notify";
import { indicatorInfo } from "../lib/indicatorMeta";
import { toolLabel } from "../lib/drawTools";
import { tfLabel } from "../lib/timeframe";
import { searchInstruments } from "../lib/feed/instruments";
import { DEFAULT_BROKER } from "../lib/feed/common";
import { actionFor, prepareInput, budgetResult, RESULT_CAP } from "./tools";
import { getScreenerDraft, setScreenerDraft } from "../lib/screenerDraft";
import { deleteScreen, listScreens, saveScreen } from "../lib/screens";
import { screenAsDraft } from "../agent/actions/screener";
import { describeIndicator, configureParams, describeRules, validateRule } from "./describe";
import { explainTrendline } from "./trendlinesExplain";
import { tfSecondsOf } from "../lib/timeframe";
import { hexToRgba } from "../lib/lineStyle";
import { loadSettings } from "../theme";
import { RSI_DIVERGENCE_DEFAULTS } from "../lib/indicators/rsiOutputs";
import { checkWhere, deriveRows, fetchFilled, formatResult, matches, SCAN_FIELDS, type ScanField, type ScanRow } from "./candleScan";

// `epic`: captured alongside `cellId` at the same point, since a cell can be
// re-pointed at a different symbol (market.select) without its id changing —
// drawings and indicators are keyed by (scope, epic), not by cellId alone, so
// undoTurn must refuse unless BOTH still match.
// `undoable: false` marks a change that is legitimately not revertible, and
// whose label already says so: a read like backtest.run/chart.range.set, a
// market.select with no prior epic to go back to, an indicator.add whose id
// collided with an existing pane, an indicator.remove whose settings
// couldn't be recovered, or one undoTurn already reverted. undoTurn skips
// these silently rather than blocking the rest of the turn forever. A change
// with no `undo` and `undoable` left unset is different: capture failed on
// something that SHOULD have been undoable but wasn't anticipated here, so
// undoTurn treats that as an error rather than silently skipping it.
// `replay`: the tool call that made this change, stamped by the session when
// it records the change; plain JSON, so unlike `undo` it survives a reload.
// "Redo" replays these in order. `createdId`: the id an add handed back, so a
// redo that gets a NEW id can remap later calls that named the old one.
export interface Change {
  label: string;
  cellId: string;
  epic?: string;
  undoable?: boolean;
  /** May resolve to the id it restored a removed object under (a re-add
   * never gets the old id back); undoTurn keeps it as `restoredId`. */
  undo?: () => Promise<void | string>;
  replay?: { tool: string; input: Record<string, unknown> };
  createdId?: string;
  /** Set by undoTurn: the id the undo re-created this change's target under,
   * so redoing a remove removes THAT object, not the vanished old id. */
  restoredId?: string;
  /** A side panel this change filled in; the turn offers a button to open it. */
  opens?: "screener";
}
export interface ExecResult { content: string; isError: boolean; change?: Change }

const NOOP_CTX = (signal: AbortSignal): ActionContext => ({ progress: () => {}, signal });
// Local tools executeTool runs itself. ask_user is the session's (it ends the turn).
const LOCAL_EXEC = new Set(["describe_indicator", "describe_rules", "validate_rule", "indicator_configure", "indicator_values", "symbol_search", "trendlines_explain_line", "candles_find"]);

const SETTLE_TIMEOUT_MS = 2000;
const SETTLE_WARNING = "\nwarning: the chart did not switch within 2 s; check chart_state before editing.";

function brokerNow(): string {
  try { return focusedChart().broker || DEFAULT_BROKER; } catch { return DEFAULT_BROKER; }
}

function cellNow(): string {
  try { return focusedChart().cellId; } catch { return ""; }
}

function epicNow(): string {
  try { return focusedChart().epic; } catch { return ""; }
}

function liveById(id: string) {
  const { chart } = focusedChart();
  return liveExprInstances(chart).find((i) => i.id === id) ?? null;
}

/** Polls `check` every 50ms until it's true or `timeoutMs` elapses (or
 * `signal` aborts). Returns whether it settled, so a caller can warn rather
 * than silently proceed on a chart that never caught up. */
export async function settleFocus(
  check: () => boolean, timeoutMs = SETTLE_TIMEOUT_MS, signal?: AbortSignal,
): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (signal?.aborted) return false;
    try { if (check()) return true; } catch { /* no focused chart yet */ }
    await new Promise((r) => setTimeout(r, 50));
  }
  try { return check(); } catch { return false; }
}

function err(e: unknown): ExecResult {
  if (e instanceof DOMException && e.name === "AbortError") throw e;
  const msg = e instanceof ActionError ? `${e.code}: ${e.message}` : e instanceof Error ? e.message : String(e);
  return { content: msg, isError: true };
}

async function run(action: string, args: Record<string, unknown>, ctx: ActionContext): Promise<unknown> {
  return invokeAction(action, args, ctx);
}

/** Old values of the keys a shallow extendData patch touches; absent keys map
 * to undefined so the undo patch clears them. */
/** The indicator's display title ("Trendlines", "Relative Strength Index"),
 * never its registry code. */
function titleOf(type: string): string {
  return indicatorInfo(type).title || type;
}

/** "a ray", "an arrow": the panel collapses repeats of these into "2 rays". */
function article(noun: string): string {
  return `${/^[aeiou]/.test(noun) ? "an" : "a"} ${noun}`;
}

function oldValues(prev: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const p = (prev && typeof prev === "object" ? prev : {}) as Record<string, unknown>;
  return Object.fromEntries(Object.keys(patch).map((k) => [k, p[k]]));
}

function pinOf(ext: unknown): string | null {
  return (ext as { mtf?: { timeframe?: string | null } } | undefined)?.mtf?.timeframe ?? null;
}

/** Human labels for BacktestConfig keys, for the "Updated backtest: ..." change
 * label (lib/backtestConfig.ts has the field list). Unlisted keys fall back to
 * the raw key name. */
const BACKTEST_KEY_LABELS: Record<string, string> = {
  longEntry: "long entry rule", longExit: "long exit rule",
  shortEntry: "short entry rule", shortExit: "short exit rule",
  longRisk: "long stop/target", shortRisk: "short stop/target",
  longScaling: "long scaling", shortScaling: "short scaling",
  longEnabled: "long side enabled", shortEnabled: "short side enabled",
  riskSynced: "sync long/short risk", costs: "costs", range: "date range",
  mode: "strategy mode", codedStrategy: "coded strategy",
  robustWindows: "robustness windows", runBaselines: "reference baselines",
  lines: "picked trend lines",
};
function backtestKeyLabel(key: string): string {
  return BACKTEST_KEY_LABELS[key] ?? key;
}

const VALUES_DEFAULT = 60;
const VALUES_MAX = 300;

const round = (n: number) => Math.round(n * 1e4) / 1e4;

/** A pane's per-bar results, aligned to the candles klinecharts holds. */
function indicatorValues(input: Record<string, unknown>): ExecResult {
  const { chart } = focusedChart();
  const id = String(input.id);
  type Pane = { name?: string; result?: unknown[]; extendData?: { divergence?: Record<string, unknown> } };
  let ind: Pane | null = null;
  for (const inds of getIndicatorsByPane(chart).values()) {
    if (inds.has(id)) { ind = inds.get(id) as Pane; break; }
  }
  if (!ind) return { content: `NOT_FOUND: no indicator with id ${id}`, isError: true };
  const data = chart.getDataList();
  const result = ind.result ?? [];
  const from = Number(input.from), to = Number(input.to);
  const rows: Array<Record<string, unknown>> = [];
  data.forEach((bar, i) => {
    if (Number.isFinite(from) && bar.timestamp < from) return;
    if (Number.isFinite(to) && bar.timestamp > to) return;
    const row: Record<string, unknown> = { t: bar.timestamp, close: bar.close };
    const r = result[i];
    if (r && typeof r === "object") {
      for (const [k, v] of Object.entries(r)) if (typeof v === "number" && Number.isFinite(v)) row[k] = round(v);
      // RSI divergence marks sit on the right-pivot bar. Without them the
      // assistant can't see what the pane draws and guesses detection is off.
      const divs = (r as { divs?: Array<{ kind: string; fromIndex: number; toIndex: number; forming?: boolean }> }).divs;
      if (divs?.length) {
        row.divs = divs.map((d) => ({
          kind: d.kind, from: data[d.fromIndex]?.timestamp, to: data[d.toIndex]?.timestamp,
          ...(d.forming ? { forming: true } : {}),
        }));
      }
    }
    rows.push(row);
  });
  // RSI: the divergence settings, so the assistant can explain a missing mark
  // (a pivot is confirmed only lookbackRight bars later).
  const div = ind.name === "RSI" ? ind.extendData?.divergence : undefined;
  const divergence = ind.name !== "RSI" ? undefined
    : div?.on ? { ...RSI_DIVERGENCE_DEFAULTS, ...div } : { on: false };
  const want = Math.min(VALUES_MAX, Math.max(1, Number(input.bars) || VALUES_DEFAULT));
  let out = rows.slice(-want);
  const body = () => JSON.stringify({ id, ...(divergence ? { divergence } : {}), rows: out, omittedOlder: rows.length - out.length });
  // Drop the oldest rows rather than let the result cap cut the JSON mid-row.
  while (out.length > 1 && body().length > RESULT_CAP - 64) out = out.slice(Math.ceil(out.length / 10));
  return { content: body(), isError: false };
}

const SCAN_MAX_BARS = 20_000;
const MARK_MAX = 500;
const MARGIN_MS = 4 * 86_400_000;
const MARK_TOOLS = ["verticalStraightLine", "rect"];

/** candles_find: scan [from, to] of the focused market without moving the
 * chart; with `mark`, draw every match as one undoable change. */
async function candlesFind(input: Record<string, unknown>, ctx: ActionContext, at: At): Promise<ExecResult> {
  const where = checkWhere(input.where ?? []);
  const from = Number(input.from);
  const to = Number(input.to);
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    return { content: "INVALID_ARGS: from and to must be times in ms with from before to", isError: true };
  }
  const fields = (Array.isArray(input.fields) && input.fields.length
    ? input.fields
    : ["time", ...where.map((c) => c.field)]) as string[];
  const bad = fields.find((f) => !SCAN_FIELDS.includes(f as ScanField));
  if (bad) return { content: `INVALID_ARGS: unknown field ${bad} (one of ${SCAN_FIELDS.join(", ")})`, isError: true };
  const cols = [...new Set(fields)] as ScanField[];
  const mark = input.mark as { tool?: unknown; color?: unknown; text?: unknown } | undefined;
  if (mark) {
    if (!MARK_TOOLS.includes(String(mark.tool))) {
      return { content: `INVALID_ARGS: mark.tool must be one of ${MARK_TOOLS.join(", ")}`, isError: true };
    }
    if (mark.color !== undefined && !/^#[0-9a-fA-F]{6}$/.test(String(mark.color))) {
      return { content: "INVALID_ARGS: mark.color must be #rrggbb", isError: true };
    }
  }
  const resolution = input.resolution ? agentPeriod(String(input.resolution))?.resolution : focusedChart().resolution;
  if (!resolution) return { content: `INVALID_ARGS: unknown resolution ${String(input.resolution)}`, isError: true };
  const barSec = tfSecondsOf(resolution);
  if (barSec == null || barSec < 60) {
    return { content: "INVALID_ARGS: scan 1 minute bars or higher; seconds bars have no history", isError: true };
  }
  if ((to - from) / 1000 / barSec > SCAN_MAX_BARS) {
    return { content: `TOO_MANY_BARS: the window is over ${SCAN_MAX_BARS} bars; use a higher timeframe or a shorter range`, isError: true };
  }
  const barMs = barSec * 1000;
  const got = await fetchFilled({
    epic: at.epic, resolution, broker: brokerNow(), priceSide: loadSettings().priceSide, signal: ctx.signal,
    fromMs: from - Math.max(MARGIN_MS, 3 * barMs), toMs: to,
  });
  const all = deriveRows(got.bars, barMs);
  const prevOf = new Map<number, ScanRow>();
  all.forEach((r, i) => { if (i > 0) prevOf.set(r.time, all[i - 1]); });
  const inWindow = all.filter((r) => r.time >= from && r.time <= to);
  const hits = inWindow.filter((r) => matches(r, where));
  const head = { epic: at.epic, resolution, scanned: inWindow.length, partial: got.partial, degraded: got.degraded };
  if (!mark || hits.length === 0) return { content: formatResult(head, hits, cols, RESULT_CAP), isError: false };

  if (hits.length > MARK_MAX) {
    return { content: `TOO_MANY_MARKS: ${hits.length} bars match; mark at most ${MARK_MAX}, so tighten the conditions`, isError: true };
  }
  if (cellNow() !== at.cellId || epicNow() !== at.epic) {
    return { content: "FOCUS_CHANGED: another chart was focused during the scan; nothing was drawn.", isError: true };
  }
  const tool = String(mark.tool);
  const color = typeof mark.color === "string" ? mark.color : undefined;
  const text = typeof mark.text === "string" ? mark.text : undefined;
  const styles = color
    ? tool === "rect"
      ? { line: { color }, polygon: { color: hexToRgba(color, 0.12), borderColor: color } }
      : { line: { color } }
    : undefined;
  // A rect spans the gap from the previous close, so a match with no previous
  // bar (the start of the market's data) has nothing to draw.
  const drawable = tool === "rect" ? hits.filter((r) => prevOf.has(r.time)) : hits;
  const specs = drawable.map((r) => {
    const prev = prevOf.get(r.time);
    const points = tool === "rect" && prev
      ? [{ timestamp: prev.time, value: prev.close }, { timestamp: r.time, value: r.open }]
      : [{ timestamp: r.time, value: r.close }];
    return { name: tool, points, styles, extendData: text ? { text, priceLabels: true } : { priceLabels: true } };
  });
  const ids = focusedDrawings().overlays.placeDrawings(specs);
  if (ids.length === 0) return { content: "DRAW_FAILED: could not create the drawings", isError: true };
  const extra: Record<string, unknown> = { marked: ids.length };
  if (ids.length < hits.length) extra.notPlaced = hits.length - ids.length;
  return {
    content: formatResult(head, hits, cols, RESULT_CAP, extra),
    isError: false,
    change: {
      label: `Marked ${ids.length} bar${ids.length === 1 ? "" : "s"}`, ...at,
      undo: async () => { focusedDrawings().overlays.removeDrawings(ids); },
    },
  };
}

/** Where a call starts: its change belongs to this cell and epic, even if the
 * user focuses another chart while it runs. */
type At = { cellId: string; epic: string };

async function local(tool: string, input: Record<string, unknown>, ctx: ActionContext, at: At): Promise<ExecResult> {
  if (tool === "describe_indicator") {
    return { content: budgetResult(tool, describeIndicator(String(input.type))), isError: false };
  }
  if (tool === "symbol_search") {
    const broker = brokerNow();
    const found = await searchInstruments(String(input.query ?? ""), broker);
    const rows = found.slice(0, 15).map((m) => ({ epic: m.epic, name: m.name, type: m.type, status: m.status }));
    return { content: budgetResult(tool, { broker, results: rows }), isError: false };
  }
  if (tool === "indicator_values") {
    return indicatorValues(input);
  }
  if (tool === "candles_find") {
    try { return await candlesFind(input, ctx, at); } catch (e) { return err(e); }
  }
  if (tool === "trendlines_explain_line") {
    const r = await explainTrendline(input, {
      chart: focusedChart().chart,
      drawingPoints: (id) => focusedDrawings().overlays.getDrawing(id)?.points ?? null,
    }, ctx.signal);
    return "error" in r ? { content: r.error, isError: true } : { content: budgetResult(tool, r.out), isError: false };
  }
  if (tool === "describe_rules") {
    return { content: budgetResult(tool, describeRules(liveExprInstances(focusedChart().chart))), isError: false };
  }
  if (tool === "validate_rule") {
    const { chart, resolution } = focusedChart();
    const secs = tfSeconds(resolution) ?? 3600;
    // Picked trendlines (bare L<n> ids) the rule may reference, read from the
    // backtest config the same way the backtest panel does (cfg.lines), so
    // unknown_line_ref lints correctly instead of flagging every L<n>.
    const cfg = (await run("backtest.config.get", {}, ctx)) as { lines?: Record<string, unknown> };
    const lines = cfg.lines ? new Set(Object.keys(cfg.lines)) : undefined;
    const out = validateRule(String(input.expr ?? ""), input.isExit === true, liveExprInstances(chart), secs, lines);
    return { content: budgetResult(tool, out), isError: false };
  }
  if (tool === "indicator_configure") {
    const id = String(input.id);
    const live = liveById(id);
    if (!live) return { content: `NOT_FOUND: no indicator with id ${id}`, isError: true };
    const prev = [...(live.calcParams ?? [])];
    const { calcParams, changed, edits } = configureParams(live.type, prev, {
      preset: input.preset as string | undefined,
      direction: input.direction as string | undefined,
      params: input.params as Record<string, number> | undefined,
    });
    await run("indicator.set", { id, calcParams }, ctx);
    const bits = [
      input.preset ? `${String(input.preset)} preset` : null,
      input.direction ? `${String(input.direction).toLowerCase()} only` : null,
      ...edits,
    ].filter(Boolean).join(", ");
    return {
      content: budgetResult(tool, { id, changed }),
      isError: false,
      change: {
        label: `${titleOf(live.type)}: ${bits || "settings changed"}`,
        ...at,
        undo: async () => { await run("indicator.set", { id, calcParams: prev }, NOOP_CTX(new AbortController().signal)); },
      },
    };
  }
  return { content: `unknown tool ${tool}`, isError: true };
}

export async function executeTool(
  tool: string, input: Record<string, unknown>, ctx: ActionContext,
): Promise<ExecResult> {
  const at: At = { cellId: cellNow(), epic: epicNow() };
  try {
    if (LOCAL_EXEC.has(tool)) return await local(tool, input, ctx, at);
    const action = actionFor(tool);
    if (!action) return { content: `UNKNOWN_TOOL: ${tool} is not available`, isError: true };
    const args = prepareInput(tool, input);
    const undoCtx = () => NOOP_CTX(new AbortController().signal);

    switch (action) {
      case "indicator.add": {
        // Snapshot ids present before the add: if the registry handed back
        // an id that already named one of the user's own panes, undoing by
        // that id would remove THEIR pane, not the one just added.
        const beforeIds = new Set(focusedChart().controller.indicators.value.map((i: { id: string }) => i.id));
        const out = (await run(action, args, ctx)) as { id: string; type: string };
        const collided = beforeIds.has(out.id);
        // The id only adds anything when it isn't the bare type (RSI2 next to
        // an existing RSI); "Added Trendlines (TRENDLINES)" just repeats it.
        const title = out.id === out.type ? titleOf(out.type) : `${titleOf(out.type)} (${out.id})`;
        return {
          content: budgetResult(tool, out), isError: false,
          change: {
            label: collided
              ? `Added ${titleOf(out.type)} (${out.id}); cannot undo (id collided with an existing pane)`
              : `Added ${title}`,
            ...at, createdId: out.id,
            // Explicitly non-undoable (the label already says so), not a capture
            // failure: undoTurn must skip it, not block the rest of the turn.
            ...(collided
              ? { undoable: false }
              : { undo: async () => { await run("indicator.remove", { id: out.id }, undoCtx()); } }),
          },
        };
      }
      case "indicator.set": {
        const id = String(args.id);
        const live = liveById(id);
        const prevParams = [...(live?.calcParams ?? [])];
        const patch = (args.extendData ?? {}) as Record<string, unknown>;
        const prevExt = oldValues(live?.extendData, patch);
        const prevPin = pinOf(live?.extendData);
        const out = await run(action, args, ctx);
        const undoArgs: Record<string, unknown> = { id, calcParams: prevParams, extendData: prevExt };
        if (args.timeframe !== undefined) undoArgs.timeframe = prevPin ?? "chart";
        return {
          content: budgetResult(tool, out), isError: false,
          change: { label: `Changed ${live ? titleOf(live.type) : id} settings`, ...at,
            undo: async () => { await run("indicator.set", undoArgs, undoCtx()); } },
        };
      }
      case "indicator.remove": {
        const id = String(args.id);
        const live = liveById(id);
        const { controller, scope } = focusedChart();
        const instMeta = controller.indicators.value.find(
          (i: { id: string; type?: string; inset?: boolean }) => i.id === id,
        );
        const inset = instMeta?.inset;
        // The pane the user is looking at right now may not have been drawn
        // yet (liveExprInstances misses it), so fall back to the bookkeeping
        // list (type) and the persisted config (calcParams/extendData) BEFORE
        // the remove call deletes both.
        const saved = !live ? loadIndicatorConfigs(scope)[id] : undefined;
        const type = live?.type ?? instMeta?.type;
        const calcParams = live?.calcParams ?? saved?.calcParams;
        const extendData = (live?.extendData ?? saved?.extendData) as Record<string, unknown> | undefined;
        const canUndo = type !== undefined;
        const out = await run(action, args, ctx);
        return {
          content: budgetResult(tool, out), isError: false,
          change: {
            label: canUndo
              ? `Removed ${titleOf(type as string)} (undo re-adds it under a new id; alerts and rules on the old id are not restored)`
              : `Removed ${type ?? id}; cannot undo (its settings could not be recovered)`,
            ...at,
            // Explicitly non-undoable (the label already says so), not a capture
            // failure: undoTurn must skip it, not block the rest of the turn.
            ...(canUndo
              ? { undo: async () => {
                  const addArgs: Record<string, unknown> = { type, inset: inset === true };
                  if (calcParams !== undefined) addArgs.calcParams = calcParams;
                  const added = (await run("indicator.add", addArgs, undoCtx())) as { id: string };
                  const ext = extendData ?? {};
                  const setArgs: Record<string, unknown> = { id: added.id, extendData: ext };
                  const pin = pinOf(ext);
                  if (type === "TRENDLINES" && pin) setArgs.timeframe = pin;
                  await run("indicator.set", setArgs, undoCtx());
                  return added.id;
                } }
              : { undoable: false }),
          },
        };
      }
      case "drawing.add": {
        const out = (await run(action, args, ctx)) as { id: string; tool: string };
        return {
          content: budgetResult(tool, out), isError: false,
          change: { label: `Drew ${article(toolLabel(out.tool).toLowerCase())}`, ...at, createdId: out.id,
            undo: async () => { await run("drawing.remove", { id: out.id }, undoCtx()); } },
        };
      }
      case "drawing.remove": {
        const snap = focusedDrawings().overlays.getDrawing(String(args.id));
        const out = await run(action, args, ctx);
        return {
          content: budgetResult(tool, out), isError: false,
          change: { label: `Removed ${article(snap ? toolLabel(snap.name).toLowerCase() : "drawing")}`, ...at,
            undo: snap ? async () => focusedDrawings().overlays.placeDrawing(snap) ?? undefined : undefined },
        };
      }
      case "backtest.config.set": {
        const before = (await run("backtest.config.get", {}, ctx)) as Record<string, unknown>;
        // Read and write are two calls: never restore one chart's config onto another.
        if (cellNow() !== at.cellId || epicNow() !== at.epic) {
          return { content: "FOCUS_CHANGED: another chart was focused during the call; nothing was written.", isError: true };
        }
        const keys = Object.keys((args.patch ?? {}) as object);
        const restore = Object.fromEntries(keys.map((k) => [k, before[k]]));
        const out = await run(action, args, ctx);
        return {
          content: budgetResult(tool, out), isError: false,
          change: { label: `Updated backtest: ${keys.map(backtestKeyLabel).join(", ")}`, ...at,
            undo: async () => { await run("backtest.config.set", { patch: restore }, undoCtx()); } },
        };
      }
      case "chart.timeframe.set": {
        const prev = focusedChart().resolution;
        const target = agentPeriod(String(args.resolution))?.resolution;
        const out = await run(action, args, ctx);
        const settled = await settleFocus(() => focusedChart().resolution === target, SETTLE_TIMEOUT_MS, ctx.signal);
        return {
          content: budgetResult(tool, out) + (settled ? "" : SETTLE_WARNING), isError: false,
          change: { label: `Timeframe ${tfLabel(prev)} to ${tfLabel(String(target ?? args.resolution))}`, ...at,
            undo: async () => {
              await run("chart.timeframe.set", { resolution: prev }, undoCtx());
              await settleFocus(() => focusedChart().resolution === prev, SETTLE_TIMEOUT_MS, undoCtx().signal);
            } },
        };
      }
      case "market.select": {
        let prev = "";
        try { prev = focusedChart().epic; } catch { /* nothing focused */ }
        // A guessed epic opens a tab that never loads (US10Y on Capital), so
        // only an epic the broker's own search returns is opened.
        const broker = brokerNow();
        const wanted = String(args.epic);
        const hit = (await searchInstruments(wanted, broker)).find((m) => m.epic.toUpperCase() === wanted.toUpperCase());
        if (!hit) {
          return {
            content: `NOT_FOUND: ${wanted} is not a market on ${broker}. Find the epic with symbol_search first; nothing was opened.`,
            isError: true,
          };
        }
        args.epic = hit.epic;
        const out = await run(action, args, ctx);
        const settled = await settleFocus(() => focusedChart().epic === String(args.epic), SETTLE_TIMEOUT_MS, ctx.signal);
        return {
          content: budgetResult(tool, out) + (settled ? "" : SETTLE_WARNING), isError: false,
          change: {
            label: `Opened ${args.epic} (a tab it opened stays open)`,
            // Stamped AFTER the switch, unlike every other change: the session
            // moves to the cell it opened, and this undo runs from there.
            cellId: cellNow(), epic: epicNow(),
            // No prior epic (nothing was focused before) means there is
            // nothing to go back to — that's a legitimate non-undoable
            // outcome, not a capture failure, so it's marked rather than
            // left to look like an error.
            ...(prev
              ? { undo: async () => {
                  await run("market.select", { epic: prev }, undoCtx());
                  await settleFocus(() => focusedChart().epic === prev, SETTLE_TIMEOUT_MS, undoCtx().signal);
                } }
              : { undoable: false }),
          },
        };
      }
      case "screen.run": {
        // The run lands in the Screener's draft for this broker; undo puts
        // the draft the user had back.
        const broker = brokerNow();
        const before = getScreenerDraft(broker);
        const out = (await run(action, args, ctx)) as {
          screen: string | null; inPanel: boolean; stats: { symbols: number; matched: number };
        };
        const what = out.screen ? `"${out.screen}"` : "a screen";
        return {
          content: budgetResult(tool, out), isError: false,
          change: {
            label: `Ran ${what} on ${out.stats.symbols} symbols: ${out.stats.matched} matched`,
            ...at, ...(out.inPanel ? { opens: "screener" as const } : {}),
            undo: async () => { setScreenerDraft(broker, before); },
          },
        };
      }
      case "screen.group": {
        // The groups land on the Screener's draft. Undo puts back only the
        // old groups, and only while the draft still shows the result they
        // were given for: a run made since must not be wiped.
        const broker = brokerNow();
        const before = getScreenerDraft(broker).groups;
        const out = (await run(action, args, ctx)) as { groups: unknown[] };
        const grouped = getScreenerDraft(broker).result;
        return {
          content: budgetResult(tool, out), isError: false,
          change: {
            label: `Grouped the screen into ${out.groups.length} ${out.groups.length === 1 ? "group" : "groups"}`,
            ...at, opens: "screener",
            undo: async () => {
              const now = getScreenerDraft(broker);
              if (now.result === grouped) setScreenerDraft(broker, { ...now, groups: before });
            },
          },
        };
      }
      case "screen.save": {
        // Undo deletes a new screen, or writes the overwritten one back as
        // it was; either way the draft gets its old id and name back.
        const broker = brokerNow();
        const before = getScreenerDraft(broker);
        const old = args.screenId != null
          ? (await listScreens()).find((x) => x.id === String(args.screenId)) ?? null
          : null;
        const out = (await run(action, args, ctx)) as { id: string; name: string; overwritten: boolean };
        return {
          content: budgetResult(tool, out), isError: false,
          change: {
            label: old ? `Saved over the screen "${old.name}"` : `Saved the screen "${out.name}"`,
            ...at, opens: "screener",
            undo: async () => {
              if (old) await saveScreen(old.name, screenAsDraft(old), old.id);
              else await deleteScreen(out.id);
              setScreenerDraft(broker, before);
            },
          },
        };
      }
      case "chart.range.set":
      case "backtest.run": {
        const out = await run(action, args, ctx);
        return {
          content: budgetResult(tool, out), isError: false,
          change: {
            label: action === "backtest.run" ? "Ran the backtest" : "Moved the visible range",
            ...at, undoable: false,
          },
        };
      }
      default: {
        const out = await run(action, args, ctx);
        return { content: budgetResult(tool, out), isError: false };
      }
    }
  } catch (e) {
    return err(e);
  }
}

export async function undoTurn(changes: Change[]): Promise<boolean> {
  for (const c of [...changes].reverse()) {
    // Explicitly non-undoable: a read-like change, a market.select with no
    // prior epic, or one undoTurn already reverted on an earlier call (see
    // below). Skip silently — there's nothing wrong here.
    if (c.undoable === false) continue;
    if (cellNow() !== c.cellId || epicNow() !== c.epic) {
      toast("Focus the chart this change was made on, then undo.");
      return false;
    }
    if (!c.undo) {
      // undoable was never marked false, so this SHOULD have had an undo
      // closure (an id collision, an indicator.remove whose settings
      // couldn't be recovered) — surface it rather than silently moving on.
      toast(`Can't undo "${c.label}": its previous settings could not be recovered.`);
      return false;
    }
    try {
      const restored = await c.undo();
      if (typeof restored === "string") c.restoredId = restored;
      // Mark reverted so a retried undoTurn (after the user fixes focus for
      // an earlier mismatch) doesn't run this revert a second time.
      c.undo = undefined;
      c.undoable = false;
    } catch (e) {
      toast(`Undo failed: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  }
  return true;
}

export interface RedoResult {
  /** Every replayed call ran; false on a focus refusal or a failed call. */
  ok: boolean;
  /** The fresh changes (with live undo closures) from the calls that ran. */
  changes: Change[];
  /** Old id to new id, for adds that came back under a different id. */
  ids: Record<string, string>;
}

/** Replays a reverted turn's recorded calls, in order, through executeTool,
 * so each one captures a fresh undo. An id an add returns differently from
 * the first time is remapped in every later call's top-level string args
 * (indicator_set / indicator_configure / drawing_remove name it as `id`). */
export async function redoTurn(changes: Change[]): Promise<RedoResult> {
  const steps = changes.filter((c) => c.replay);
  const ids: Record<string, string> = {};
  const out: Change[] = [];
  if (steps.length === 0) return { ok: false, changes: out, ids };
  if (cellNow() !== steps[0].cellId || epicNow() !== steps[0].epic) {
    toast("Focus the chart this change was made on, then redo.");
    return { ok: false, changes: out, ids };
  }
  // Every step acts on the focused chart, so a switch mid-redo stops it; the
  // replayed market_select is the one step that moves focus on purpose.
  let expected = cellNow();
  for (const c of steps) {
    if (cellNow() !== expected) {
      toast("You switched charts, so redo stopped.");
      return { ok: false, changes: out, ids };
    }
    const { tool } = c.replay!;
    // A remove whose undo re-created its target under a new id must now
    // remove that one; this rename is internal, not news for the model.
    const local: Record<string, string> = { ...ids };
    const oldId = c.replay!.input.id;
    if (c.restoredId && typeof oldId === "string") local[oldId] = c.restoredId;
    const input = Object.fromEntries(
      Object.entries(c.replay!.input).map(([k, v]) => [k, typeof v === "string" && local[v] ? local[v] : v]),
    );
    const r = await executeTool(tool, input, NOOP_CTX(new AbortController().signal));
    if (tool === "market_select") expected = cellNow();
    if (r.isError) {
      toast(`Redo stopped at "${c.label}": ${r.content}`);
      return { ok: false, changes: out, ids };
    }
    if (!r.change) continue;
    if (c.createdId && r.change.createdId && r.change.createdId !== c.createdId) {
      ids[c.createdId] = r.change.createdId;
    }
    out.push({ ...r.change, replay: { tool, input } });
  }
  return { ok: true, changes: out, ids };
}
