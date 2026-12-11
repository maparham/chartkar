// The assistant's tool surface: an allowlist over the agent action registry
// (same handlers the MCP bridge drives) plus assistant-only tools that
// run locally (assistant/describe.ts, assistant/session.ts).
import { listActions } from "../agent/registry";
import { VALID_TYPES } from "../agent/actions/indicators";
import type { ToolDef } from "./types";
import { SCAN_FIELDS, SCAN_OPS } from "./candleScan";

export const TOOL_TO_ACTION: Record<string, string> = {
  chart_state: "chart.state",
  chart_timeframe_set: "chart.timeframe.set",
  chart_range_set: "chart.range.set",
  market_select: "market.select",
  tab_list: "tab.list",
  indicator_list: "indicator.list",
  indicator_add: "indicator.add",
  indicator_set: "indicator.set",
  indicator_remove: "indicator.remove",
  drawing_list: "drawing.list",
  drawing_add: "drawing.add",
  drawing_remove: "drawing.remove",
  backtest_config_get: "backtest.config.get",
  backtest_config_set: "backtest.config.set",
  backtest_run: "backtest.run",
  backtest_result: "backtest.result",
  screen_list: "screen.list",
  screen_run: "screen.run",
  screen_save: "screen.save",
  screen_group: "screen.group",
};
const ACTION_TO_TOOL = Object.fromEntries(Object.entries(TOOL_TO_ACTION).map(([t, a]) => [a, t]));

export const LOCAL_TOOLS = [
  "ask_user", "describe_indicator", "indicator_configure", "describe_rules", "validate_rule",
  "indicator_values", "symbol_search", "trendlines_explain_line", "candles_find",
] as const;

export function actionFor(tool: string): string | null {
  return Object.prototype.hasOwnProperty.call(TOOL_TO_ACTION, tool) ? TOOL_TO_ACTION[tool] : null;
}

const DESCRIPTION_OVERRIDES: Record<string, string> = {
  backtest_run:
    "Run a backtest with the current configuration on the focused chart and return a summary of its metrics. It can take a while.",
  screen_run:
    "Run a screen over many symbols: where a condition holds on the last bar. Either screenId (from screen_list, run as saved) or resolution + expression in the backtest rule language (call validate_rule first). Symbols: the given epics (find them with symbol_search), else every open chart tab. Indicator refs like RSI.bullDiv come from the focused chart. Returns matches with column values, skipped symbols and stats. When inPanel is true the screen and its result are also put in the Screener panel, where the user can open, edit or save it; otherwise show the matches in your reply.",
  chart_state:
    "Numeric state of the focused chart: epic, resolution, broker, visible time range, active indicators (id/type), a drawings summary and the last N visible candles (OHLCV). Read-only.",
};
const BRIDGE_ONLY = /ui_wait|handle|screenshot/i;

/** Drop sentences written for the MCP bridge (handles, ui_wait, screenshots). */
function cleanDescription(desc: string): string {
  return desc
    .split(/(?<=\.)\s+/)
    .filter((s) => !BRIDGE_ONLY.test(s))
    .join(" ")
    .trim();
}

const LOCAL_DEFS: ToolDef[] = [
  {
    name: "ask_user",
    description:
      "Ask the user ONE question with 2 to 5 short options: to clarify a request, to offer fixes when something did not happen as expected, or to offer next steps after a change. The user's pick (or their own words) comes back as this tool's result.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["lead", "question", "options"],
      properties: {
        lead: { type: "string", description: "one plain sentence shown above the question: the cause or the outcome" },
        question: { type: "string", description: "one short plain sentence" },
        details: { type: "string", description: "optional technical reasoning, hidden behind a \"More\" link; plain text, a few sentences" },
        options: {
          type: "array", minItems: 2, maxItems: 5,
          items: {
            type: "object", additionalProperties: false, required: ["label"],
            properties: {
              label: { type: "string", description: "a plain action, at most five words" },
              description: { type: "string", description: "the exact change, shown on hover" },
            },
          },
        },
      },
    },
  },
  {
    name: "describe_indicator",
    description:
      "Describe an indicator type's settings: each input's key, label, default, range and tip, plus its presets and directions. Call before configuring a type you have not seen described.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["type"],
      properties: { type: { type: "string", enum: VALID_TYPES } },
    },
  },
  {
    name: "indicator_configure",
    description:
      "Change an indicator instance's numeric settings by name: apply a preset, a direction, and/or params keyed by the keys describe_indicator returned. Merges onto the live settings.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: { type: "string" },
        preset: { type: "string" },
        direction: { type: "string" },
        params: { type: "object", additionalProperties: { type: "number" } },
      },
    },
  },
  {
    name: "indicator_values",
    description:
      "Read-only: an indicator pane's computed values per bar on the focused chart (time in ms, close, and each numeric output), newest last. Use this to answer questions about past values (\"where was RSI oversold\"). For RSI, `divergence` is the pane's detection settings and a row's `divs` lists the divergences drawn ending at that bar (from/to in ms; forming = not yet confirmed). A pivot is confirmed only lookbackRight bars after it, so the newest bars cannot carry a confirmed mark yet. from/to (ms) pick a window; otherwise the last `bars` loaded bars.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: { type: "string", description: "pane id from indicator_list" },
        bars: { type: "number", description: "how many bars, newest last (default 60, max 300)" },
        from: { type: "number", description: "window start, ms" },
        to: { type: "number", description: "window end, ms" },
      },
    },
  },
  {
    name: "candles_find",
    description:
      "Read-only scan of the focused chart's market over any date range, without moving the chart. Each bar has time, weekday (0=Sun, of the trading session), open, high, low, close, change% (vs previous close), gap% (open vs previous close) and afterWeekend (true when a weekend lies between this bar and the previous one). where: conditions joined by AND. Returns matching rows as tuples in `cols` order. With mark, it also draws each match (verticalStraightLine at the bar, or rect over the gap from previous close to open) as one undoable change. partial or degraded in the result means the data is incomplete: say so, and never conclude that nothing matched. Use this for any question about past bars.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["from", "to"],
      properties: {
        from: { type: "number", description: "window start, ms" },
        to: { type: "number", description: "window end, ms" },
        resolution: { type: "string", description: "timeframe to scan, e.g. 1D or 4H (default: the chart's)" },
        where: {
          type: "array",
          items: {
            type: "object", additionalProperties: false, required: ["field", "op", "value"],
            properties: {
              field: { type: "string", enum: [...SCAN_FIELDS] },
              op: { type: "string", enum: [...SCAN_OPS] },
              value: { type: ["number", "boolean"] },
            },
          },
        },
        fields: { type: "array", items: { type: "string", enum: [...SCAN_FIELDS] }, description: "columns to return (default: time and the filtered fields)" },
        mark: {
          type: "object", additionalProperties: false, required: ["tool"],
          properties: {
            tool: { type: "string", enum: ["verticalStraightLine", "rect"] },
            color: { type: "string", description: "#rrggbb" },
            text: { type: "string", description: "label on each mark" },
          },
        },
      },
    },
  },
  {
    name: "trendlines_explain_line",
    description:
      "Read-only. For a Trendlines indicator on the focused chart: whether it draws a given line (a drawing's id, or two points), which settings block it with the measured value and the limit, and the smallest settings change verified to draw it, with how many other lines that change adds or removes. Use it when the user asks why a line is missing or how to get one; pass the fix's keys to indicator_configure.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["id"],
      properties: {
        id: { type: "string", description: "Trendlines indicator id from indicator_list" },
        drawingId: { type: "string", description: "a line drawing's id from drawing_list" },
        t1: { type: "number", description: "first point time, ms" },
        p1: { type: "number", description: "first point price" },
        t2: { type: "number", description: "second point time, ms" },
        p2: { type: "number", description: "second point price" },
      },
    },
  },
  {
    name: "symbol_search",
    description:
      "Search the focused chart's broker for markets by name or ticker (\"10 year\", \"treasury\", \"gold\", \"AAPL\"). Returns up to 15 {epic, name, type, status}. Epics differ per broker: always find one here before market_select.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["query"],
      properties: { query: { type: "string", description: "a name or ticker; try a shorter or different word if nothing matches" } },
    },
  },
  {
    name: "describe_rules",
    description:
      "The backtest rule language: indicators, wrappers, crosses, candle fields, timeframes, conditions, patterns, and the focused chart's panes usable as <id>.<output>. Call once before writing rules.",
    input_schema: { type: "object", additionalProperties: false, properties: {} },
  },
  {
    name: "validate_rule",
    description: "Check one rule expression. Returns ok, errors with positions, and warmupBars.",
    input_schema: {
      type: "object", additionalProperties: false, required: ["expr"],
      properties: { expr: { type: "string" }, isExit: { type: "boolean" } },
    },
  },
];

export function buildTools(): ToolDef[] {
  const out: ToolDef[] = [];
  for (const a of listActions()) {
    const tool = ACTION_TO_TOOL[a.name];
    if (!tool) continue;
    const properties: Record<string, Record<string, unknown>> = {};
    for (const [k, p] of Object.entries(a.params.properties)) properties[k] = { ...p };
    if (tool === "indicator_add" && properties.type) properties.type.enum = VALID_TYPES;
    out.push({
      name: tool,
      description: DESCRIPTION_OVERRIDES[tool] ?? cleanDescription(a.description),
      input_schema: {
        type: "object", properties, required: a.params.required ?? [], additionalProperties: false,
      },
    });
  }
  out.sort((x, y) => x.name.localeCompare(y.name));
  return [...out, ...LOCAL_DEFS];
}

export function prepareInput(tool: string, input: Record<string, unknown>): Record<string, unknown> {
  if (tool === "chart_state") {
    const bars = Number(input.bars ?? 60);
    return { ...input, bars: Math.min(Number.isFinite(bars) ? bars : 60, 200) };
  }
  return input;
}

export const RESULT_CAP = 8192;

interface BacktestLike {
  metrics?: unknown;
  trades?: Array<{ entry_time?: number; exit_time?: number }>;
  analysis?: Record<string, unknown>;
}

export function budgetResult(tool: string, value: unknown): string {
  let v = value;
  if ((tool === "backtest_run" || tool === "backtest_result") && v && typeof v === "object") {
    const r = v as BacktestLike;
    const trades = r.trades ?? [];
    v = {
      metrics: r.metrics ?? null,
      tradeCount: trades.length,
      firstTradeAt: trades[0]?.entry_time ?? null,
      lastTradeAt: trades[trades.length - 1]?.exit_time ?? null,
      analysisKeys: Object.keys(r.analysis ?? {}),
    };
  }
  const s = JSON.stringify(v ?? null);
  return s.length <= RESULT_CAP ? s : `${s.slice(0, RESULT_CAP)}…[truncated]`;
}
