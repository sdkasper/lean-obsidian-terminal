import { describe, it, expect, vi } from "vitest";
import { leafForLocation } from "./terminal-opener";

function fakeWorkspace() {
  return {
    getRightLeaf: vi.fn(() => null),
    getLeaf: vi.fn(() => null),
  };
}

describe("leafForLocation", () => {
  it("opens in the right sidebar for 'right'", () => {
    const ws = fakeWorkspace();
    leafForLocation(ws as never, "right");
    expect(ws.getRightLeaf).toHaveBeenCalledWith(false);
    expect(ws.getLeaf).not.toHaveBeenCalled();
  });

  it("opens a main-area tab for 'tab'", () => {
    const ws = fakeWorkspace();
    leafForLocation(ws as never, "tab");
    expect(ws.getLeaf).toHaveBeenCalledWith("tab");
  });

  it("splits to the right for 'split-right'", () => {
    const ws = fakeWorkspace();
    leafForLocation(ws as never, "split-right");
    expect(ws.getLeaf).toHaveBeenCalledWith("split", "vertical");
  });

  it("splits below for 'bottom'", () => {
    const ws = fakeWorkspace();
    leafForLocation(ws as never, "bottom");
    expect(ws.getLeaf).toHaveBeenCalledWith("split", "horizontal");
  });
});
