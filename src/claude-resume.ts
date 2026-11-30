import { SESSION_ID_RE } from "./session-state";

/**
 * Pure logic for "resume each tab's Claude session by itself". No Obsidian or
 * Node imports, so every rule here is unit-tested. The tab manager supplies the
 * I/O (reading ~/.claude/sessions, running `ps`).
 */

/** What Claude Code writes to ~/.claude/sessions/<pid>.json (fields used here). */
export interface ClaudeRecord {
  pid: number;
  sessionId: string;
  cwd: string;
}

/** Any session file, interactive or not; used by the running-session guard. */
export interface SessionFile {
  pid: number;
  sessionId: string;
  procStart: string;
}

function parseObject(raw: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function isPid(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v > 0;
}

/** Validate an interactive session file. Null for anything missing or malformed. */
export function parseClaudeRecord(raw: string): ClaudeRecord | null {
  const o = parseObject(raw);
  if (!o) return null;
  if (o.kind !== "interactive") return null;
  if (!isPid(o.pid)) return null;
  if (typeof o.sessionId !== "string" || !SESSION_ID_RE.test(o.sessionId)) return null;
  if (typeof o.cwd !== "string" || !o.cwd.startsWith("/")) return null;
  return { pid: o.pid, sessionId: o.sessionId.toLowerCase(), cwd: o.cwd };
}

export function parseSessionFile(raw: string): SessionFile | null {
  const o = parseObject(raw);
  if (!o) return null;
  if (!isPid(o.pid)) return null;
  if (typeof o.sessionId !== "string" || !SESSION_ID_RE.test(o.sessionId)) return null;
  if (typeof o.procStart !== "string" || !o.procStart) return null;
  return { pid: o.pid, sessionId: o.sessionId.toLowerCase(), procStart: o.procStart };
}

/** Parse `ps -axo pid=,ppid=` output into parent pid → child pids. */
export function parsePsTable(out: string): Map<number, number[]> {
  const children = new Map<number, number[]>();
  for (const line of out.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const ppid = Number(m[2]);
    const list = children.get(ppid);
    if (list) list.push(pid);
    else children.set(ppid, [pid]);
  }
  return children;
}

/**
 * The Claude process that owns a tab: the shell itself (`exec claude`) or one of
 * its direct children (typed `claude`, an alias, an `eval`). Grandchildren are
 * not tracked. A record only counts when its own pid is the candidate's pid.
 */
export function findTabClaude(
  shellPid: number,
  children: Map<number, number[]>,
  read: (pid: number) => ClaudeRecord | null
): ClaudeRecord | null {
  for (const pid of [shellPid, ...(children.get(shellPid) ?? [])]) {
    const rec = read(pid);
    if (rec && rec.pid === pid) return rec;
  }
  return null;
}

/**
 * Claude's `procStart` ("Sun Nov 29 10:38:42 2026") is UTC. Parse it as an epoch,
 * never compare the strings. Also used for `ps -o lstart=` run with TZ=UTC.
 */
export function parseProcStart(s: string): number | null {
  const t = Date.parse(s.trim().replace(/\s+/g, " ") + " GMT");
  return Number.isNaN(t) ? null : t;
}

export function startMatches(procStart: string, lstart: string | null, toleranceMs = 2000): boolean {
  // Unknown start time (ps failed): count it as a match, so a live session is never double-resumed.
  if (lstart === null) return true;
  const a = parseProcStart(procStart);
  const b = parseProcStart(lstart);
  if (a === null || b === null) return true;
  return Math.abs(a - b) <= toleranceMs;
}

export type GuardDecision = "go" | "wait" | "skip";

export interface GuardProbe {
  /** True when a process with this pid exists (kill(pid, 0) succeeded, or failed with EPERM). */
  alive(pid: number): boolean;
  /** `ps -o lstart= -p <pid>` with TZ=UTC LC_ALL=C, or null when unavailable. */
  lstart(pid: number): string | null;
}

/**
 * Running-session guard. A file with this session id counts as a live process
 * when its pid exists and its start time matches (a reused pid doesn't). If the
 * live pid is the tab's own Claude (still exiting after its PTY was killed):
 * "wait". Any other live pid: "skip". Otherwise "go".
 */
export function guardDecision(
  sessionId: string,
  ownPid: number | undefined,
  files: SessionFile[],
  probe: GuardProbe
): GuardDecision {
  let decision: GuardDecision = "go";
  for (const f of files) {
    if (f.sessionId !== sessionId) continue;
    if (!probe.alive(f.pid)) continue;
    if (!startMatches(f.procStart, probe.lstart(f.pid))) continue;
    if (ownPid !== undefined && f.pid === ownPid) decision = "wait";
    else return "skip";
  }
  return decision;
}

/** Resume-on-restore is switched on and this platform supports it (it reads ~/.claude and runs `ps`: not Windows). */
export function resumeSupported(settings: { resumeClaudeOnRestore: boolean }, platform: string): boolean {
  return settings.resumeClaudeOnRestore && platform !== "win32";
}

/**
 * Decides when a tab's stored resume fields must be cleared. One per tab.
 * Every method that can say "clear" returns true; the caller clears the three
 * fields. Once teardown has begun nothing ever clears.
 */
export class ResumeTracker {
  // Two flags, not one: `recordSeen` lasts until a reset (Claude was seen at all),
  // `recordSinceWrite` restarts at each write (our command left a trace).
  private recordSeen = false;
  private recordSinceWrite = false;
  /** none: nothing written; written: we wrote the command; running: OSC 133 B said it started. */
  private phase: "none" | "written" | "running" = "none";
  private tornDown = false;

  teardown(): void {
    this.tornDown = true;
  }

  get isTornDown(): boolean {
    return this.tornDown;
  }

  /** The resume command was written to the shell. */
  onWrite(): void {
    this.phase = "written";
    this.recordSinceWrite = false;
  }

  /** OSC 133 B: a command started. Only counts for the command we wrote. */
  onCommandStart(): void {
    if (this.phase === "written") this.phase = "running";
  }

  /** A session record for this tab was read. */
  onRecord(): void {
    if (this.tornDown) return;
    this.recordSeen = true;
    this.recordSinceWrite = true;
  }

  /** No record found now. Clears only if a record was seen by this tracker before. */
  onRecordGone(): boolean {
    if (this.tornDown || !this.recordSeen) return false;
    this.reset();
    return true;
  }

  /**
   * OSC 133 A. After we wrote the resume command, the restored shell's own extra
   * A (before any B) is ignored; the A after B means the command ended. Without a
   * write, an A after a record was seen means Claude is gone.
   */
  onPromptStart(): boolean {
    if (this.tornDown) return false;
    if (this.phase !== "none") {
      if (this.phase === "written") return false;
      this.reset();
      return true;
    }
    if (this.recordSeen) {
      this.reset();
      return true;
    }
    return false;
  }

  /**
   * 30 s after the write: for shells that never print B (macOS /bin/bash 3.2) or
   * have no OSC 133, clear if no B and no record showed up.
   */
  onBackstop(): boolean {
    if (this.tornDown || this.phase === "none") return false;
    if (this.phase === "running" || this.recordSinceWrite) return false;
    this.reset();
    return true;
  }

  private reset(): void {
    this.recordSeen = false;
    this.recordSinceWrite = false;
    this.phase = "none";
  }
}

/**
 * Which tab runs each session's resume. A disable kills every tab's Claude, so
 * two tabs that held the same session both find no live process and would both
 * resume it; the second one to ask is refused here. A claim counts only while
 * its owner still holds that resume (`stillHolds`), so a cleared or closed tab
 * never blocks another. It only has to cover the gap before the owner's Claude
 * writes its session file: once that record is read the claim is released and
 * the running-session guard sees the live process.
 */
export class ResumeClaims<T> {
  private owners = new Map<string, T>();

  /** True when `owner` may resume `sessionId` (and now holds the claim). */
  claim(sessionId: string, owner: T, stillHolds: (o: T) => boolean): boolean {
    const current = this.owners.get(sessionId);
    if (current !== undefined && current !== owner && stillHolds(current)) return false;
    this.owners.set(sessionId, owner);
    return true;
  }

  release(owner: T): void {
    for (const [id, o] of this.owners) if (o === owner) this.owners.delete(id);
  }

  /** Used by tests. */
  holdsAny(owner: T): boolean {
    for (const o of this.owners.values()) if (o === owner) return true;
    return false;
  }
}

/** Throttle: true at most once per `intervalMs`. */
export function makeThrottle(intervalMs: number, now: () => number): () => boolean {
  let last = -Infinity;
  return () => {
    const t = now();
    if (t - last < intervalMs) return false;
    last = t;
    return true;
  };
}
