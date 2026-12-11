// @vitest-environment jsdom
// jsdom (not the suite's default `node` env): undo.ts imports ./tools, which
// imports VALID_TYPES from agent/actions/indicators.ts, which pulls in
// klinecharts, which touches `window` at module-load time (same reason
// tools.test.ts / describe.test.ts need it).
import { describe, it, expect, beforeEach, vi } from "vitest";
import { installMemStorage } from "../lib/testMemStorage";

installMemStorage();

const focus = { cellId: "c1", epic: "US100", resolution: "HOUR", scope: "s1" };
let liveInstances: Array<{ id: string; type: string; calcParams: number[]; extendData?: unknown }> = [];
// Distinct from liveInstances: a pane can be tracked here (persisted
// bookkeeping, survives even when not drawn) without yet appearing in
// liveExprInstances (which only sees what klinecharts has actually computed).
let controllerIndicators: Array<{ id: string; type: string; inset?: boolean }> = [];
let dataList: Array<{ timestamp: number; close: number }> = [];
let savedConfigs: Record<string, { calcParams?: number[]; extendData?: unknown }> = {};

vi.mock("../agent/actions/chart", () => ({
  focusedChart: () => ({ ...focus, chart: { getDataList: () => dataList }, controller: { indicators: { value: controllerIndicators } } }),
  agentPeriod: (s: string) => ({ resolution: s === "1D" ? "DAY" : s }),
}));
vi.mock("../agent/actions/drawings", () => ({
  focusedDrawings: () => ({ overlays: drawings, epic: focus.epic, cellId: focus.cellId }),
}));
// indicator_values reads klinecharts' per-bar results off the pane.
let panes = new Map<string, Map<string, { result?: unknown[] }>>();
vi.mock("../lib/indicators", () => ({ liveExprInstances: () => liveInstances, getIndicatorsByPane: () => panes }));
vi.mock("../lib/persist/artifacts", () => ({ loadIndicatorConfigs: () => savedConfigs }));
vi.mock("../lib/notify", () => ({ toast: vi.fn() }));
const OLD_SCREEN = {
  id: "s1", name: "Old", broker: "capital", resolution: "DAY", symbols: ["A"], expression: "close > 1",
  columns: [], indicators: {}, source: "list", includeOpenBar: false, created_at: 0, updated_at: 0,
};
const screensApi = vi.hoisted(() => ({ listScreens: vi.fn(), saveScreen: vi.fn(), deleteScreen: vi.fn() }));
vi.mock("../lib/screens", async (orig) => ({ ...(await orig<typeof import("../lib/screens")>()), ...screensApi }));
// The broker's symbol search: market_select only opens epics it returns.
const searchInstruments = vi.fn(async (q: string, _broker?: string) =>
  [{ epic: q.toUpperCase(), name: q, status: "TRADEABLE", type: "COMMODITIES", pricePrecision: 2 }]);
vi.mock("../lib/feed/instruments", () => ({ searchInstruments: (q: string, b?: string) => searchInstruments(q, b) }));
vi.mock("../lib/feed/common", () => ({ DEFAULT_BROKER: "capital" }));

const drawings = {
  getDrawing: vi.fn((id: string) => (id === "d1" ? { name: "segment", points: [], styles: { line: { size: 3 } }, lock: false, visible: true, zLevel: 0, extendData: {} } : null)),
  placeDrawing: vi.fn(() => "d9"),
  placeDrawings: vi.fn((specs: unknown[]) => specs.map((_, i) => `m${i}`)),
  removeDrawings: vi.fn((ids: string[]) => ids.length),
};
// candles_find: the real scan logic, a fake backend read.
const fetchFilled = vi.fn();
vi.mock("./candleScan", async (orig) => ({
  ...(await orig<typeof import("./candleScan")>()),
  fetchFilled: (a: unknown) => fetchFilled(a),
}));

import { clearRegistryForTest, registerAction } from "../agent/registry";
import { executeTool, undoTurn, redoTurn } from "./undo";
import { getScreenerDraft, resetScreenerDrafts, setScreenerDraft } from "../lib/screenerDraft";

const ctx = { progress: () => {}, signal: new AbortController().signal };
const calls: Array<[string, unknown]> = [];

function reg(name: string, result: (args: Record<string, unknown>) => unknown) {
  registerAction({
    name, description: name, kind: "write",
    params: { type: "object", properties: {
      id: { type: "string" }, type: { type: "string" }, calcParams: { type: "array" },
      extendData: { type: "object" }, timeframe: { type: "string" }, patch: { type: "object" },
      resolution: { type: "string" }, tool: { type: "string" }, points: { type: "array" },
      inset: { type: "boolean" }, epic: { type: "string" }, expression: { type: "string" },
      name: { type: "string" }, screenId: { type: "string" }, column: { type: "string" }, groups: { type: "array" },
    } },
    handler: async (args) => { calls.push([name, args]); return result(args); },
  });
}

beforeEach(() => {
  clearRegistryForTest();
  calls.length = 0;
  drawings.getDrawing.mockClear();
  drawings.placeDrawing.mockClear();
  drawings.placeDrawings.mockClear();
  drawings.removeDrawings.mockClear();
  fetchFilled.mockReset();
  focus.cellId = "c1";
  focus.epic = "US100";
  liveInstances = [{ id: "TL", type: "TRENDLINES", calcParams: [5, 0, 2], extendData: { showStats: true } }];
  controllerIndicators = [{ id: "TL", type: "TRENDLINES", inset: false }];
  savedConfigs = {};
  reg("indicator.add", (a) => ({ id: `${a.type}2`, type: a.type, cellId: "c1" }));
  reg("indicator.remove", (a) => ({ removed: a.id }));
  reg("indicator.set", (a) => ({ id: a.id }));
  reg("drawing.add", () => ({ id: "d1", tool: "segment" }));
  reg("drawing.remove", (a) => ({ removed: a.id }));
  reg("backtest.config.get", () => ({ longEntry: { combine: "AND", rules: [] }, costs: { quantity: 1 } }));
  reg("backtest.config.set", (a) => a.patch);
  // The real action fills the Screener draft; this stand-in does the same.
  reg("screen.run", () => {
    setScreenerDraft("capital", { ...getScreenerDraft("capital"), expression: "RSI(14) < 30" });
    return { screen: null, inPanel: true, stats: { symbols: 4, matched: 2 } };
  });
  reg("screen.group", () => {
    setScreenerDraft("capital", { ...getScreenerDraft("capital"), groups: { column: "c", groups: [{ name: "G", epics: ["A"] }] } });
    return { groups: [{ name: "G", matches: 1 }], other: 0, notInResult: [] };
  });
  reg("screen.save", (a) => {
    setScreenerDraft("capital", { ...getScreenerDraft("capital"), currentId: String(a.screenId ?? "new1") });
    return { id: String(a.screenId ?? "new1"), name: String(a.name ?? "Old"), overwritten: a.screenId != null };
  });
  reg("chart.timeframe.set", (a) => { focus.resolution = String(a.resolution) === "1D" ? "DAY" : String(a.resolution); return {}; });
  // Like the real jumpToEpic: the focused-chart provider re-points a render later.
  reg("market.select", (a) => { setTimeout(() => { focus.epic = String(a.epic); focus.cellId = "c9"; }, 120); return {}; });
});

describe("executeTool", () => {
  it("refuses tools outside the allowlist", async () => {
    const r = await executeTool("order_place", {}, ctx);
    expect(r.isError).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it("returns ActionErrors as is_error results", async () => {
    const r = await executeTool("indicator_set", { id: "NOPE", bogus: 1 }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/bogus|INVALID/i);
  });

  it("indicator_add undo removes the new instance", async () => {
    const r = await executeTool("indicator_add", { type: "RSI" }, ctx);
    expect(r.change!.label).toMatch(/Added Relative Strength Index \(RSI2\)/);
    await undoTurn([r.change!]);
    expect(calls.at(-1)).toEqual(["indicator.remove", { id: "RSI2" }]);
  });

  it("indicator_set undo restores calcParams and old extendData values", async () => {
    const r = await executeTool("indicator_set", { id: "TL", extendData: { showStats: false, debug: true } }, ctx);
    await undoTurn([r.change!]);
    const [name, args] = calls.at(-1)!;
    expect(name).toBe("indicator.set");
    expect(args).toEqual({ id: "TL", calcParams: [5, 0, 2], extendData: { showStats: true, debug: undefined } });
  });

  it("indicator_configure merges onto live params and is undoable", async () => {
    liveInstances = [{ id: "R", type: "RSI", calcParams: [14] }];
    const r = await executeTool("indicator_configure", { id: "R", params: { p0: 21 } }, ctx);
    expect(r.isError).toBe(false);
    expect(calls.at(-1)).toEqual(["indicator.set", { id: "R", calcParams: [21] }]);
    await undoTurn([r.change!]);
    expect(calls.at(-1)).toEqual(["indicator.set", { id: "R", calcParams: [14] }]);
  });

  it("indicator_configure labels the change with titles, not codes", async () => {
    liveInstances = [{ id: "R", type: "RSI", calcParams: [14] }];
    const r = await executeTool("indicator_configure", { id: "R", params: { p0: 21 } }, ctx);
    expect(r.change!.label).not.toMatch(/\bRSI\b|p0/);
    expect(r.change!.label).toMatch(/^Relative Strength Index: /);
    // The card shows the value, not just the setting's name.
    expect(r.change!.label).toMatch(/ 14 to 21$/);
  });

  it("indicator_configure reports unknown keys", async () => {
    liveInstances = [{ id: "R", type: "RSI", calcParams: [14] }];
    const r = await executeTool("indicator_configure", { id: "R", params: { length: 21 } }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/p0/);
  });

  it("drawing_remove undo re-places the full snapshot", async () => {
    const r = await executeTool("drawing_remove", { id: "d1" }, ctx);
    await undoTurn([r.change!]);
    expect(drawings.placeDrawing).toHaveBeenCalledWith(expect.objectContaining({ name: "segment", styles: { line: { size: 3 } } }));
  });

  it("backtest_config_set undo restores only the patched keys", async () => {
    const r = await executeTool("backtest_config_set", { patch: { longEntry: { combine: "OR", rules: [{ expr: "x" }] } } }, ctx);
    await undoTurn([r.change!]);
    expect(calls.at(-1)).toEqual(["backtest.config.set", { patch: { longEntry: { combine: "AND", rules: [] } } }]);
  });

  it("screen_run offers the Screener and undo restores the previous draft", async () => {
    resetScreenerDrafts();
    setScreenerDraft("capital", { ...getScreenerDraft("capital"), expression: "close > 1" });
    const r = await executeTool("screen_run", { resolution: "4H", expression: "RSI(14) < 30" }, ctx);
    expect(r.change).toMatchObject({ label: "Ran a screen on 4 symbols: 2 matched", opens: "screener" });
    expect(getScreenerDraft("capital").expression).toBe("RSI(14) < 30");
    expect(await undoTurn([r.change!])).toBe(true);
    expect(getScreenerDraft("capital").expression).toBe("close > 1");
  });

  it("screen_group offers the Screener and undo drops the groups", async () => {
    resetScreenerDrafts();
    const r = await executeTool("screen_group", { column: "c", groups: [] }, ctx);
    expect(r.change).toMatchObject({ label: "Grouped the screen into 1 group", opens: "screener" });
    expect(getScreenerDraft("capital").groups).not.toBeNull();
    expect(await undoTurn([r.change!])).toBe(true);
    expect(getScreenerDraft("capital").groups).toBeNull();
  });

  it("screen_group undo leaves a screen run since then alone", async () => {
    resetScreenerDrafts();
    const r = await executeTool("screen_group", { column: "c", groups: [] }, ctx);
    const newer = { ...getScreenerDraft("capital"), expression: "newer", result: { matches: [], skipped: [], stats: { symbols: 0, matched: 0, skipped: 0, ms: 0 } }, groups: null };
    setScreenerDraft("capital", newer);
    expect(await undoTurn([r.change!])).toBe(true);
    expect(getScreenerDraft("capital")).toBe(newer);
  });

  it("screen_save undo deletes a new screen and restores the draft", async () => {
    resetScreenerDrafts();
    const r = await executeTool("screen_save", { name: "Mine" }, ctx);
    expect(r.change).toMatchObject({ label: 'Saved the screen "Mine"', opens: "screener" });
    expect(await undoTurn([r.change!])).toBe(true);
    expect(screensApi.deleteScreen).toHaveBeenCalledWith("new1");
    expect(getScreenerDraft("capital").currentId).toBeNull();
  });

  it("screen_save over a screen: undo writes the old version back", async () => {
    screensApi.listScreens.mockResolvedValue([OLD_SCREEN]);
    const r = await executeTool("screen_save", { screenId: "s1" }, ctx);
    expect(r.change!.label).toBe('Saved over the screen "Old"');
    expect(await undoTurn([r.change!])).toBe(true);
    const [name, draft, id] = screensApi.saveScreen.mock.calls.at(-1)!;
    expect([name, id]).toEqual(["Old", "s1"]);
    expect(draft).toEqual({
      broker: "capital", resolution: "DAY", symbols: ["A"], expression: "close > 1",
      columns: [], indicators: {}, source: "list", includeOpenBar: false,
    });
  });

  it("undo runs in reverse order", async () => {
    const a = await executeTool("indicator_add", { type: "RSI" }, ctx);
    const b = await executeTool("drawing_add", { tool: "segment", points: [{ value: 1 }] }, ctx);
    calls.length = 0;
    await undoTurn([a.change!, b.change!]);
    expect(calls.map((c) => c[0])).toEqual(["drawing.remove", "indicator.remove"]);
  });

  it("refuses to undo on another chart", async () => {
    const r = await executeTool("indicator_add", { type: "RSI" }, ctx);
    focus.cellId = "c2";
    calls.length = 0;
    expect(await undoTurn([r.change!])).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("market_select waits for the focus to settle before returning", async () => {
    focus.epic = "US100";
    const r = await executeTool("market_select", { epic: "GOLD" }, ctx);
    expect(r.isError).toBe(false);
    expect(focus.epic).toBe("GOLD");
    expect(r.change!.cellId).toBe("c9");
  });

  it("market_select refuses an epic the broker's search does not return", async () => {
    focus.epic = "US100";
    searchInstruments.mockResolvedValueOnce([{ epic: "US10YR", name: "US 10-Year", status: "TRADEABLE", type: "RATES", pricePrecision: 3 }]);
    const n = calls.length;
    const r = await executeTool("market_select", { epic: "US10Y" }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/NOT_FOUND.*symbol_search/);
    expect(calls.length).toBe(n);
    expect(focus.epic).toBe("US100");
  });

  it("symbol_search returns the broker's matches", async () => {
    searchInstruments.mockResolvedValueOnce([{ epic: "US10YR", name: "US 10-Year", status: "TRADEABLE", type: "RATES", pricePrecision: 3 }]);
    const r = await executeTool("symbol_search", { query: "10 year" }, ctx);
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.content).results[0]).toMatchObject({ epic: "US10YR", name: "US 10-Year" });
    expect(r.change).toBeUndefined();
  });

  it("a failing undo step reports false", async () => {
    const r = await executeTool("indicator_add", { type: "RSI" }, ctx);
    clearRegistryForTest();
    expect(await undoTurn([r.change!])).toBe(false);
  });

  // --- fix round 1 -----------------------------------------------------

  // Finding 1: a partial undo (refused midway) must not re-run reverts that
  // already succeeded when the user fixes focus and retries.
  it("marks a reverted change so a retried undo does not re-run it", async () => {
    const a = await executeTool("indicator_add", { type: "RSI" }, ctx); // captured on c1
    focus.cellId = "c2";
    const b = await executeTool("indicator_add", { type: "EMA" }, ctx); // captured on c2
    calls.length = 0;
    // Undo attempted while still focused on c2: b (c2) reverts; a (c1) is refused.
    expect(await undoTurn([a.change!, b.change!])).toBe(false);
    expect(calls).toEqual([["indicator.remove", { id: "EMA2" }]]);
    // Fix focus and retry: only a's revert should run now; b must not re-run.
    focus.cellId = "c1";
    expect(await undoTurn([a.change!, b.change!])).toBe(true);
    expect(calls.map((c) => c[0])).toEqual(["indicator.remove", "indicator.remove"]);
    expect(calls[1]).toEqual(["indicator.remove", { id: "RSI2" }]);
  });

  // Finding 2: a cellId match alone isn't enough — the same cell can be
  // re-pointed at a different symbol (drawings/indicators are per epic).
  it("refuses to undo when the epic changed on the same cell", async () => {
    const r = await executeTool("drawing_remove", { id: "d1" }, ctx);
    focus.epic = "GOLD"; // same cellId, different symbol
    calls.length = 0;
    expect(await undoTurn([r.change!])).toBe(false);
    expect(calls).toHaveLength(0);
    expect(drawings.placeDrawing).not.toHaveBeenCalled();
  });

  // Finding 3: indicator.remove undo falls back to the persisted config when
  // the pane never computed (liveExprInstances misses it).
  it("indicator_remove falls back to persisted config when the pane isn't live", async () => {
    liveInstances = []; // not drawn/computed
    controllerIndicators = [{ id: "HIDDEN1", type: "SLOPE", inset: true }];
    savedConfigs = { HIDDEN1: { calcParams: [9], extendData: { foo: 1 } } };
    const r = await executeTool("indicator_remove", { id: "HIDDEN1" }, ctx);
    expect(r.isError).toBe(false);
    expect(r.change!.undo).toBeDefined();
    expect(r.change!.label).not.toMatch(/cannot undo/i);
    await undoTurn([r.change!]);
    const addCall = calls.find((c) => c[0] === "indicator.add");
    expect(addCall).toBeDefined();
    expect(addCall![1]).toEqual({ type: "SLOPE", calcParams: [9], inset: true });
  });

  // Finding 3 (continued): when nothing at all can be recovered, the change
  // is explicitly marked non-undoable (its label already says so) so it does
  // not block the rest of the turn forever — undoTurn skips it rather than
  // treating it as an unexpected failure.
  it("indicator_remove cannot undo when nothing can be captured", async () => {
    liveInstances = [];
    controllerIndicators = [];
    savedConfigs = {};
    const r = await executeTool("indicator_remove", { id: "GHOST" }, ctx);
    expect(r.isError).toBe(false);
    expect(r.change!.undo).toBeUndefined();
    expect(r.change!.undoable).toBe(false);
    expect(r.change!.label).toMatch(/cannot undo/i);
    expect(await undoTurn([r.change!])).toBe(true);
  });

  // Finding 4: undo-by-id must never be offered when the new id already
  // named one of the user's own panes.
  it("indicator_add gives no undo when the new id collides with an existing pane", async () => {
    controllerIndicators = [{ id: "RSI2", type: "RSI", inset: false }];
    const r = await executeTool("indicator_add", { type: "RSI" }, ctx);
    expect(r.isError).toBe(false);
    expect(r.change!.undo).toBeUndefined();
    expect(r.change!.undoable).toBe(false);
    expect(r.change!.label).toMatch(/cannot undo/i);
    expect(await undoTurn([r.change!])).toBe(true);
  });

  // Finding (M1): a change explicitly marked non-undoable at capture must not
  // block the rest of the turn from being reverted.
  it("a cannot-undo change does not block the rest of the turn from being undone", async () => {
    controllerIndicators = [{ id: "RSI2", type: "RSI", inset: false }];
    const collided = await executeTool("indicator_add", { type: "RSI" }, ctx); // id collides, undoable: false
    controllerIndicators = [];
    const ok = await executeTool("indicator_add", { type: "EMA" }, ctx); // normally undoable
    calls.length = 0;
    expect(await undoTurn([collided.change!, ok.change!])).toBe(true);
    expect(calls).toEqual([["indicator.remove", { id: "EMA2" }]]);
  });

  // M5: validate_rule reads the backtest config's picked lines (same source
  // the backtest panel reads from) so a bare L<n> ref is checked rather than
  // left unchecked.
  it("validate_rule checks a picked-line ref against the backtest config's lines", async () => {
    clearRegistryForTest();
    reg("backtest.config.get", () => ({ lines: { L1: {} } }));
    const ok = await executeTool("validate_rule", { expr: "candle.close x> L1" }, ctx);
    expect(ok.isError).toBe(false);
    expect(JSON.parse(ok.content)).toMatchObject({ ok: true });
    const bad = await executeTool("validate_rule", { expr: "candle.close x> L2" }, ctx);
    const parsed = JSON.parse(bad.content);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors[0].message).toMatch(/L2 is not one of this rule's lines/);
  });

  // Finding 5: a chart that never settles must not fail silently.
  it("warns in the result content when the chart does not settle in time", async () => {
    vi.useFakeTimers();
    try {
      clearRegistryForTest();
      reg("market.select", () => ({})); // never updates focus - simulates a stuck UI
      const p = executeTool("market_select", { epic: "GOLD" }, ctx);
      await vi.advanceTimersByTimeAsync(2100);
      const r = await p;
      expect(r.isError).toBe(false);
      expect(r.content).toMatch(/did not switch within 2 s/i);
      expect(focus.epic).toBe("US100");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("chart focus during a call", () => {
  it("stamps a change with the chart the call started on", async () => {
    clearRegistryForTest();
    reg("drawing.add", () => { focus.cellId = "c2"; focus.epic = "GOLD"; return { id: "d1", tool: "segment" }; });
    const r = await executeTool("drawing_add", { tool: "segment", points: [] }, ctx);
    expect(r.change).toMatchObject({ cellId: "c1", epic: "US100" });
  });

  it("writes no backtest config when another chart is focused between read and write", async () => {
    clearRegistryForTest();
    reg("backtest.config.get", () => { focus.cellId = "c2"; return { costs: { quantity: 1 } }; });
    reg("backtest.config.set", (a) => a.patch);
    const r = await executeTool("backtest_config_set", { patch: { costs: { quantity: 2 } } }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/FOCUS_CHANGED/);
    expect(calls.map((c) => c[0])).toEqual(["backtest.config.get"]);
  });
});

describe("redoTurn", () => {
  it("stops when the user focuses another chart between steps", async () => {
    clearRegistryForTest();
    reg("drawing.add", () => { focus.cellId = "c2"; return { id: "d1", tool: "segment" }; });
    const step = (n: number) => ({ label: `Drew ${n}`, cellId: "c1", epic: "US100", replay: { tool: "drawing_add", input: { tool: "segment", points: [] } } });
    const r = await redoTurn([step(1), step(2)]);
    expect(r.ok).toBe(false);
    expect(r.changes).toHaveLength(1);
    expect(calls).toHaveLength(1);
  });

  it("replays recorded calls in order and remaps an id the add hands back differently", async () => {
    const changes = [
      { label: "Added RSI", cellId: "c1", epic: "US100", createdId: "RSI7", replay: { tool: "indicator_add", input: { type: "RSI" } } },
      { label: "Changed RSI settings", cellId: "c1", epic: "US100", replay: { tool: "indicator_set", input: { id: "RSI7", calcParams: [21] } } },
    ];
    liveInstances = [...liveInstances, { id: "RSI2", type: "RSI", calcParams: [14] }];
    calls.length = 0;
    const r = await redoTurn(changes);
    expect(r.ok).toBe(true);
    expect(r.ids).toEqual({ RSI7: "RSI2" });
    expect(calls.map((c) => c[0])).toEqual(["indicator.add", "indicator.set"]);
    expect(calls[1][1]).toMatchObject({ id: "RSI2", calcParams: [21] });
    expect(r.changes).toHaveLength(2);
    expect(r.changes[1].replay!.input).toMatchObject({ id: "RSI2" });
    expect(typeof r.changes[0].undo).toBe("function");
  });

  it("undo then redo of a remove targets the re-created pane, not the vanished id", async () => {
    const r = await executeTool("indicator_remove", { id: "TL" }, ctx);
    const change = { ...r.change!, replay: { tool: "indicator_remove", input: { id: "TL" } } };
    await undoTurn([change]);
    expect(change.restoredId).toBe("TRENDLINES2");
    controllerIndicators = [...controllerIndicators, { id: "TRENDLINES2", type: "TRENDLINES", inset: false }];
    calls.length = 0;
    const red = await redoTurn([change]);
    expect(red.ok).toBe(true);
    expect(red.ids).toEqual({});
    expect(calls[0]).toEqual(["indicator.remove", { id: "TRENDLINES2" }]);
  });

  it("refuses on another chart without running anything", async () => {
    calls.length = 0;
    const r = await redoTurn([{ label: "Drew a segment", cellId: "c2", epic: "US100", replay: { tool: "drawing_add", input: { tool: "segment" } } }]);
    expect(r.ok).toBe(false);
    expect(calls).toHaveLength(0);
  });
});

describe("indicator_values", () => {
  it("returns a pane's per-bar numbers aligned to candles, windowed and read-only", async () => {
    dataList = [1, 2, 3, 4].map((i) => ({ timestamp: i * 1000, close: 100 + i }));
    panes = new Map([["p1", new Map([["RSI", { result: [{ rsi1: 55.123456 }, { rsi1: 29.5 }, { rsi1: NaN }, { rsi1: 40 }] }]])]]);
    calls.length = 0;
    const r = await executeTool("indicator_values", { id: "RSI", from: 2000, to: 3000 }, ctx);
    expect(r.isError).toBe(false);
    expect(r.change).toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(JSON.parse(r.content).rows).toEqual([{ t: 2000, close: 102, rsi1: 29.5 }, { t: 3000, close: 103 }]);
  });

  it("drops the oldest rows to fit the result cap instead of cutting the JSON", async () => {
    dataList = Array.from({ length: 300 }, (_, i) => ({ timestamp: 1e12 + i, close: 20000 + i }));
    panes = new Map([["p1", new Map([["RSI", { result: dataList.map(() => ({ rsi1: 33.3333, rsi2: 44.4444 })) }]])]]);
    const r = await executeTool("indicator_values", { id: "RSI", bars: 300 }, ctx);
    const parsed = JSON.parse(r.content);
    expect(parsed.rows.at(-1).t).toBe(1e12 + 299);
    expect(parsed.omittedOlder).toBeGreaterThan(0);
  });

  it("includes RSI divergence marks and the pane's divergence settings", async () => {
    dataList = [1, 2, 3, 4].map((i) => ({ timestamp: i * 1000, close: 100 + i }));
    const result = [
      { val: 20 }, { val: 25 }, { val: 30 },
      { val: 32, divs: [{ kind: "bullish", fromIndex: 0, fromValue: 20, toIndex: 3, toValue: 32, forming: true }] },
    ];
    const extendData = { divergence: { on: true, lookbackRight: 5, showForming: true } };
    panes = new Map([["p1", new Map([["RSI", { name: "RSI", result, extendData }]])]]);
    const parsed = JSON.parse((await executeTool("indicator_values", { id: "RSI" }, ctx)).content);
    expect(parsed.rows.at(-1).divs).toEqual([{ kind: "bullish", from: 1000, to: 4000, forming: true }]);
    expect(parsed.rows[0].divs).toBeUndefined();
    expect(parsed.divergence).toMatchObject({ on: true, lookbackLeft: 5, lookbackRight: 5, showForming: true });
  });

  it("reports divergence as off when the RSI pane has it disabled", async () => {
    dataList = [{ timestamp: 1000, close: 1 }];
    panes = new Map([["p1", new Map([["RSI", { name: "RSI", result: [{ val: 50 }], extendData: {} }]])]]);
    const parsed = JSON.parse((await executeTool("indicator_values", { id: "RSI" }, ctx)).content);
    expect(parsed.divergence).toEqual({ on: false });
  });

  it("reports an unknown pane", async () => {
    panes = new Map();
    const r = await executeTool("indicator_values", { id: "NOPE" }, ctx);
    expect(r.isError).toBe(true);
  });
});

describe("candles_find", () => {
  const DAY = 86_400_000;
  const t = (iso: string) => Date.parse(iso);
  const bar = (time: number, open: number, close: number) =>
    ({ timestamp: time, open, high: Math.max(open, close), low: Math.min(open, close), close, volume: 0 });
  // Thu, Fri, Mon: one weekend gap up on Monday.
  const week = [
    bar(t("2026-11-12T00:00:00Z"), 99, 100),
    bar(t("2026-11-13T00:00:00Z"), 100, 101),
    bar(t("2026-11-16T00:00:00Z"), 103, 104),
  ];
  const gapUp = [
    { field: "gap%", op: ">", value: 0 },
    { field: "afterWeekend", op: "==", value: true },
  ];
  const range = { from: t("2026-11-12T00:00:00Z"), to: t("2026-11-17T00:00:00Z"), resolution: "1D" };
  const ok = (bars = week) => fetchFilled.mockResolvedValue({ bars, partial: false, degraded: null });

  it("returns only the matching bars, read-only", async () => {
    ok();
    const r = await executeTool("candles_find", { ...range, where: gapUp }, ctx);
    expect(r.isError).toBe(false);
    expect(r.change).toBeUndefined();
    const j = JSON.parse(r.content);
    expect(j.matched).toBe(1);
    expect(j.scanned).toBe(3);
    expect(j.cols).toEqual(["time", "gap%", "afterWeekend"]);
    expect(j.rows).toEqual([[t("2026-11-16T00:00:00Z"), 1.98, true]]);
  });

  it("fetches a calendar margin before the window so a Monday has its Friday", async () => {
    ok();
    const from = t("2026-11-16T00:00:00Z");
    await executeTool("candles_find", { from, to: from + DAY, resolution: "HOUR_4", where: gapUp }, ctx);
    expect(fetchFilled.mock.calls[0][0].fromMs).toBeLessThanOrEqual(from - 4 * DAY);
  });

  it("marks every match as one undoable change", async () => {
    ok();
    const r = await executeTool("candles_find", { ...range, where: gapUp, mark: { tool: "verticalStraightLine", color: "#FF4D4F" } }, ctx);
    expect(r.isError).toBe(false);
    expect(drawings.placeDrawings).toHaveBeenCalledTimes(1);
    expect(drawings.placeDrawings.mock.calls[0][0]).toHaveLength(1);
    expect(r.change?.label).toBe("Marked 1 bar");
    expect(JSON.parse(r.content).marked).toBe(1);
    expect(await undoTurn([r.change!])).toBe(true);
    expect(drawings.removeDrawings).toHaveBeenCalledWith(["m0"]);
  });

  it("draws a gap rect from the previous close to the open", async () => {
    ok();
    await executeTool("candles_find", { ...range, where: gapUp, mark: { tool: "rect" } }, ctx);
    expect((drawings.placeDrawings.mock.calls[0][0][0] as { points: unknown }).points).toEqual([
      { timestamp: t("2026-11-13T00:00:00Z"), value: 101 },
      { timestamp: t("2026-11-16T00:00:00Z"), value: 103 },
    ]);
  });

  it("skips a rect for a match with no previous bar and counts it", async () => {
    ok();
    const r = await executeTool("candles_find", { ...range, where: [{ field: "close", op: ">", value: 0 }], mark: { tool: "rect" } }, ctx);
    const specs = drawings.placeDrawings.mock.calls[0][0] as Array<{ points: unknown[] }>;
    expect(specs).toHaveLength(2);
    for (const sp of specs) expect(sp.points).toHaveLength(2);
    const j = JSON.parse(r.content);
    expect(j.marked).toBe(2);
    expect(j.notPlaced).toBe(1);
  });

  it("records no change when nothing matches", async () => {
    ok(week.slice(0, 2));
    const r = await executeTool("candles_find", { ...range, where: gapUp, mark: { tool: "rect" } }, ctx);
    expect(r.isError).toBe(false);
    expect(r.change).toBeUndefined();
    expect(drawings.placeDrawings).not.toHaveBeenCalled();
  });

  it("refuses to mark more than 500 bars", async () => {
    ok(Array.from({ length: 600 }, (_, i) => bar(t("2026-01-01T00:00:00Z") + i * DAY, 1, 1)));
    const r = await executeTool("candles_find", {
      from: t("2026-01-01T00:00:00Z"), to: t("2027-12-31T00:00:00Z"), resolution: "1D",
      where: [{ field: "close", op: ">", value: 0 }], mark: { tool: "verticalStraightLine" },
    }, ctx);
    expect(r.isError).toBe(true);
    expect(drawings.placeDrawings).not.toHaveBeenCalled();
  });

  it("checks mark before fetching", async () => {
    for (const mark of [{ tool: "circle" }, { tool: "rect", color: "red" }]) {
      const r = await executeTool("candles_find", { ...range, where: gapUp, mark }, ctx);
      expect(r.isError).toBe(true);
    }
    expect(fetchFilled).not.toHaveBeenCalled();
  });

  it("refuses a window over 20000 bars before fetching", async () => {
    const r = await executeTool("candles_find", {
      from: t("2024-11-01T00:00:00Z"), to: t("2026-11-01T00:00:00Z"), resolution: "MINUTE", where: gapUp,
    }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/20000/);
    expect(fetchFilled).not.toHaveBeenCalled();
  });

  it("names the valid fields for a bad condition", async () => {
    const r = await executeTool("candles_find", { ...range, where: [{ field: "nope", op: ">", value: 0 }] }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/gap%/);
  });

  it("does not mark when focus moved during the read", async () => {
    fetchFilled.mockImplementation(async () => { focus.cellId = "c2"; return { bars: week, partial: false, degraded: null }; });
    const r = await executeTool("candles_find", { ...range, where: gapUp, mark: { tool: "rect" } }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/FOCUS_CHANGED/);
    expect(drawings.placeDrawings).not.toHaveBeenCalled();
  });

  it("reports DRAW_FAILED when no drawing could be placed", async () => {
    ok();
    drawings.placeDrawings.mockImplementationOnce(() => []);
    const r = await executeTool("candles_find", { ...range, where: gapUp, mark: { tool: "rect" } }, ctx);
    expect(r.isError).toBe(true);
    expect(r.content).toMatch(/DRAW_FAILED/);
    expect(r.change).toBeUndefined();
  });
});
