// Trade selection coupling: setTradeSelected is the single writer of editTradeSignal
// and drives the panel + per-switch pending discard. These are plain signals, so the
// highest-risk wiring is unit-testable without a runtime.

import { describe, it, expect, beforeEach } from "vitest";
import {
  confirmRequest,
  requestConfirm,
  tradeLineUiSignal,
  editTradeSignal,
  tradePanelOpen,
  pendingEditsSignal,
  setTradeSelected,
  toggleTradeSelected,
  selectTradeLine,
  toggleTradeHidden,
} from "./signals";

describe("setTradeSelected coupling", () => {
  beforeEach(() => {
    tradeLineUiSignal.set({ hidden: [], hovered: null, selected: null, selectedField: null });
    editTradeSignal.set(null);
    tradePanelOpen.set(false);
    pendingEditsSignal.set({});
  });

  it("loads the trade into edit mode and reveals the panel", () => {
    setTradeSelected("A");
    expect(tradeLineUiSignal.value.selected).toBe("A");
    expect(editTradeSignal.value).toBe("A");
    expect(tradePanelOpen.value).toBe(true);
  });

  it("switching trades discards the outgoing trade's pending, not the incoming's", () => {
    pendingEditsSignal.set({ A: { stop: 1 }, B: { takeProfit: 2 } });
    setTradeSelected("A");
    setTradeSelected("B");
    expect(pendingEditsSignal.value.A).toBeUndefined();
    expect(pendingEditsSignal.value.B).toEqual({ takeProfit: 2 });
    expect(tradeLineUiSignal.value.selected).toBe("B");
    expect(editTradeSignal.value).toBe("B");
  });

  it("toggle clears the selection when re-selecting the same trade", () => {
    setTradeSelected("A", "price", false);
    toggleTradeSelected("A");
    expect(tradeLineUiSignal.value.selected).toBeNull();
    expect(editTradeSignal.value).toBeNull();
  });

  it("a dock-row click selects without opening the ticket", () => {
    toggleTradeSelected("A");
    expect(tradeLineUiSignal.value.selected).toBe("A");
    expect(tradePanelOpen.value).toBe(false);
  });

  it("a dock-row click on the selected trade keeps an open ticket open", () => {
    setTradeSelected("A");
    toggleTradeSelected("A");
    expect(tradeLineUiSignal.value.selected).toBe("A");
    expect(tradePanelOpen.value).toBe(true);
  });

  it("deselecting exits edit mode AND closes the panel", () => {
    setTradeSelected("A");
    expect(tradePanelOpen.value).toBe(true);
    setTradeSelected(null);
    expect(tradeLineUiSignal.value.selected).toBeNull();
    expect(editTradeSignal.value).toBeNull();
    expect(tradePanelOpen.value).toBe(false);
  });

  it("a single click on the active line keeps an open ticket open", () => {
    setTradeSelected("A", "price"); // double-click opened the ticket
    selectTradeLine("A", "price", false);
    expect(tradeLineUiSignal.value.selected).toBe("A");
    expect(tradePanelOpen.value).toBe(true);
  });

  it("a single click on the active line still deselects with no ticket open", () => {
    setTradeSelected("A", "price", false);
    selectTradeLine("A", "price", false);
    expect(tradeLineUiSignal.value.selected).toBeNull();
  });

  it("hiding the selected trade deselects it (edit mode clears in lockstep)", () => {
    setTradeSelected("A");
    toggleTradeHidden("A");
    expect(tradeLineUiSignal.value.hidden).toContain("A");
    expect(tradeLineUiSignal.value.selected).toBeNull();
    expect(editTradeSignal.value).toBeNull();
  });
});

describe("requestConfirm", () => {
  it("dismisses a request that a newer one replaces", () => {
    const cancelled: string[] = [];
    requestConfirm({ message: "a", onConfirm: () => {}, onCancel: () => cancelled.push("a") });
    requestConfirm({ message: "b", onConfirm: () => {}, onCancel: () => cancelled.push("b") });
    expect(cancelled).toEqual(["a"]);
    expect(confirmRequest.value?.message).toBe("b");
    confirmRequest.set(null);
  });
});
