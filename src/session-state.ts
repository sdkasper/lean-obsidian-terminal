/**
 * Shared types for terminal session persistence.
 *
 * SavedTab is the unit of persistence — one per terminal session (tab).
 * SavedViewState is what TerminalView.getState/setState serialize.
 */

export interface SavedTab {
  /** User-visible tab name (e.g. "Terminal 3" or a renamed value). */
  name: string;
  /** Tab accent color (hex or empty). Matches TAB_COLORS values. */
  color: string;
  /** Working directory when the session was started. */
  cwd: string;
  /**
   * Serialized xterm.js buffer (from @xterm/addon-serialize).
   * Absent when persistBuffer setting is off, or when nothing has been written yet.
   */
  bufferSerial?: string;
  /**
   * Command to run after the shell spawns on restore
   * (e.g. "claude --resume <uuid>").
   */
  resumeCommand?: string;
  /**
   * Folder the Claude session was started in. Restore spawns the shell here so
   * `claude --resume <id>` finds the session (Claude keys sessions by folder).
   */
  resumeCwd?: string;
  /** Pid of the Claude process that owned the session when captured (see the running-session guard). */
  resumePid?: number;
  /** Whether this tab was pinned when state was captured. */
  pinned?: boolean;
}

export interface SavedViewState {
  /** Tabs in their original left-to-right order. */
  tabs: SavedTab[];
  /** Index of the tab that was active when state was captured. */
  activeIndex: number;
}

/**
 * A SavedTab captured at close time, for the recent-sessions rescue buffer.
 * Stored in plugin data (data.json), not in workspace.json.
 */
export interface RecentSession extends SavedTab {
  /** Epoch ms when the tab was closed. */
  closedAt: number;
}

/** Claude session ids are UUID v4. */
export const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const RESUME_PREFIX = "claude --resume ";

/**
 * `claude --resume <uuid>`: the only resume command that is ever stored or run. No `i` flag:
 * the prefix and the id are lower-case only; ids are lower-cased first (normalizeResumeCommand).
 */
export const RESUME_CMD_RE = new RegExp(`^${RESUME_PREFIX}${SESSION_ID_RE.source.slice(1)}`);

/** The resume command for a session id. Ids are lower-cased so one session never has two spellings. */
export function resumeCommandFor(sessionId: string): string {
  return RESUME_PREFIX + sessionId.toLowerCase();
}

/**
 * A stored or incoming resume command in its one accepted form, or undefined. The exact lower-case
 * prefix is required; an upper-case id is accepted and lower-cased.
 */
export function normalizeResumeCommand(raw: string): string | undefined {
  if (!raw.startsWith(RESUME_PREFIX)) return undefined;
  const command = resumeCommandFor(sessionIdFromResume(raw));
  return RESUME_CMD_RE.test(command) ? command : undefined;
}

/** The session id in a stored resume command (one that already passed RESUME_CMD_RE). */
export function sessionIdFromResume(command: string): string {
  return command.slice(RESUME_PREFIX.length);
}

/** The three fields that say "resume this Claude session on restore". They travel together. */
export type ResumeFields = Pick<SavedTab, "resumeCommand" | "resumeCwd" | "resumePid">;

export const NO_RESUME: ResumeFields = { resumeCommand: undefined, resumeCwd: undefined, resumePid: undefined };

export function resumeFieldsOf(src: ResumeFields): ResumeFields {
  return { resumeCommand: src.resumeCommand, resumeCwd: src.resumeCwd, resumePid: src.resumePid };
}
