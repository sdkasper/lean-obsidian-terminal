/**
 * Keep the terminal view across a plugin disable/update.
 *
 * A cleanup registered last in onload (it runs before Obsidian closes the views)
 * captures each terminal leaf's view state into `unload-state.json` in
 * the plugin folder (never data.json: the plugin's own async saveData may be
 * mid-write, and a broken data.json resets every setting). On the next load the
 * file is turned back into views, once, and deleted.
 */

export const UNLOAD_STATE_FILE = "unload-state.json";

export interface UnloadFs {
  writeFileSync(path: string, data: string): void;
  renameSync(from: string, to: string): void;
  readFileSync(path: string, encoding: "utf-8"): string;
  existsSync(path: string): boolean;
  rmSync(path: string, options?: { force?: boolean }): void;
}

function file(dir: string, join: (...p: string[]) => string): string {
  return join(dir, UNLOAD_STATE_FILE);
}

/** A leaf's state counts only when it carries at least one tab. */
export function hasTabs(state: unknown): boolean {
  if (!state || typeof state !== "object") return false;
  const tabs = (state as { tabs?: unknown }).tabs;
  return Array.isArray(tabs) && tabs.length > 0;
}

/**
 * Write the captured states (tmp file, then rename). With nothing to keep, delete
 * any old file so a terminal closed on purpose stays closed.
 */
export function writeUnloadState(
  fs: UnloadFs,
  dir: string,
  join: (...p: string[]) => string,
  states: unknown[]
): void {
  const target = file(dir, join);
  const keep = states.filter(hasTabs);
  if (keep.length === 0) {
    fs.rmSync(target, { force: true });
    return;
  }
  const tmp = target + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(keep));
  fs.renameSync(tmp, target);
}

/** The captured states, or null when there is no file. A corrupt file reads as []. */
export function readUnloadState(
  fs: UnloadFs,
  dir: string,
  join: (...p: string[]) => string
): unknown[] | null {
  const target = file(dir, join);
  if (!fs.existsSync(target)) return null;
  try {
    const v: unknown = JSON.parse(fs.readFileSync(target, "utf-8"));
    return Array.isArray(v) ? (v as unknown[]).filter(hasTabs) : [];
  } catch {
    return [];
  }
}

export function deleteUnloadState(
  fs: UnloadFs,
  dir: string,
  join: (...p: string[]) => string
): void {
  fs.rmSync(file(dir, join), { force: true });
}
