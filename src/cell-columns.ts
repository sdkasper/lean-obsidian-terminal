import type { IBufferLine, IBufferRange } from "@xterm/xterm";

/**
 * Link range for a match found in `line.translateToString(true)`. A string index
 * is not a column once a line holds wide characters (an emoji takes two cells but
 * one or two string units), so walk the cells to translate it.
 *
 * Keeps the end convention the providers always had: one cell past the link.
 */
export function linkRange(line: IBufferLine, index: number, length: number, y: number): IBufferRange {
  const columns: number[] = [];
  for (let x = 0; x < line.length; x++) {
    const cell = line.getCell(x);
    // Width 0 is the second half of a wide character: it adds nothing to the string.
    if (!cell || cell.getWidth() === 0) continue;
    const units = (cell.getChars() || " ").length;
    for (let i = 0; i < units; i++) columns.push(x);
  }
  const column = (i: number): number => columns[i] ?? line.length;
  return { start: { x: column(index) + 1, y }, end: { x: column(index + length) + 1, y } };
}
