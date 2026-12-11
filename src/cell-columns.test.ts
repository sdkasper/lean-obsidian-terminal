import { describe, it, expect } from "vitest";
import { Terminal } from "@xterm/xterm";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { linkRange } from "./cell-columns";

// Real xterm buffer with the Unicode 11 widths the terminal uses.
async function range(text: string, link = "[[Home]]") {
  const t = new Terminal({ rows: 5, cols: 60, allowProposedApi: true });
  t.loadAddon(new Unicode11Addon());
  t.unicode.activeVersion = "11";
  await new Promise<void>((resolve) => t.write(text, resolve));
  const line = t.buffer.active.getLine(0)!;
  const index = line.translateToString(true).indexOf(link);
  const r = linkRange(line, index, link.length, 1);
  return [r.start.x, r.end.x];
}

const CHECK = "\u2705"; // 1 string unit, 2 cells
const ROCKET = "\u{1F680}"; // 2 string units, 2 cells

describe("linkRange", () => {
  it("is index + 1 to index + length + 1 without wide characters", async () => {
    expect(await range("see [[Home]] end")).toEqual([5, 13]);
  });
  it.each([
    ["after one U+2705", `${CHECK} [[Home]]`, [4, 12]],
    ["after two U+2705", `${CHECK}${CHECK} [[Home]]`, [6, 14]],
    ["after U+1F680", `${ROCKET} [[Home]]`, [4, 12]],
    ["after both kinds", `${CHECK}${ROCKET} [[Home]]`, [6, 14]],
    ["before an emoji", `[[Home]] ${CHECK}`, [1, 9]],
    ["with no space before the emoji", `[[Home]]${CHECK}`, [1, 9]],
  ])("%s", async (_name, text, expected) => {
    expect(await range(text)).toEqual(expected);
  });
});
