/**
 * Pick the command a new tab runs once its shell is ready, or `undefined` for none.
 *
 * A tab with a `resumeCommand` runs that instead, so it gets no startup command.
 * Next comes the caller's `startupCommand`, where an empty string opens a plain
 * shell. Otherwise a fresh tab (no restored buffer) runs the global setting.
 */
export function pickStartupCommand(
  opts: { startupCommand?: string; resumeCommand?: string; bufferSerial?: string } | undefined,
  globalCommand: string
): string | undefined {
  if (opts?.resumeCommand) return undefined;
  if (opts?.startupCommand !== undefined) return opts.startupCommand || undefined;
  if (opts?.bufferSerial) return undefined;
  return globalCommand || undefined;
}
