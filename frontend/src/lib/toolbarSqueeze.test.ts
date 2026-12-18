// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { applySqueeze } from "./toolbarSqueeze";

// jsdom has no layout, so fake it: the bar is `barWidth` wide and its last
// child ends at a right edge that shrinks with each fold step.
function fakeBar(barWidth: number, needByLevel: number[]) {
  const bar = document.createElement("header");
  const kid = document.createElement("span");
  bar.appendChild(kid);
  const level = () => [3, 2, 1].find((i) => bar.hasAttribute(`data-sq${i}`)) ?? 0;
  bar.getBoundingClientRect = () => ({ left: 0, right: barWidth, width: barWidth } as DOMRect);
  kid.getBoundingClientRect = () => {
    const right = needByLevel[level()];
    return { left: 0, right, width: right } as DOMRect;
  };
  return bar;
}

describe("applySqueeze", () => {
  it("does not fold a bar that fits", () => {
    const bar = fakeBar(2000, [1990, 1700, 1500, 1000]);
    expect(applySqueeze(bar)).toBe(0);
    expect(bar.hasAttribute("data-sq1")).toBe(false);
  });

  it("folds just enough steps to fit", () => {
    const bar = fakeBar(1600, [2040, 1700, 1500, 1000]);
    expect(applySqueeze(bar)).toBe(2);
    expect(bar.hasAttribute("data-sq1")).toBe(true);
    expect(bar.hasAttribute("data-sq2")).toBe(true);
    expect(bar.hasAttribute("data-sq3")).toBe(false);
  });

  it("unfolds again when the bar gets wider", () => {
    const narrow = fakeBar(900, [2040, 1700, 1500, 1000]);
    expect(applySqueeze(narrow)).toBe(3);
    narrow.getBoundingClientRect = () => ({ left: 0, right: 2100, width: 2100 } as DOMRect);
    expect(applySqueeze(narrow)).toBe(0);
    expect(narrow.hasAttribute("data-sq3")).toBe(false);
  });
});
