import { describe, it, expect } from "vitest";
import {
  parseClaudeRecord, parseSessionFile, parsePsTable, findTabClaude, parseProcStart,
  startMatches, guardDecision, ResumeTracker, ResumeClaims, makeThrottle, resumeSupported, type ClaudeRecord, type SessionFile,
} from "./claude-resume";
import { RESUME_CMD_RE, normalizeResumeCommand, resumeCommandFor, sessionIdFromResume } from "./session-state";

const ID = "ba1b35f6-3dca-44df-b1c1-3577191339f9";
const ID2 = "e3df138d-ed7b-4e12-bb79-5074d6bc61a4";

const rec = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ pid: 100, sessionId: ID, cwd: "/Users/x/Tech", kind: "interactive", procStart: "Sun Nov 29 10:38:42 2026", ...over });

describe("parseClaudeRecord", () => {
  it("accepts a good interactive record", () => {
    expect(parseClaudeRecord(rec())).toEqual({ pid: 100, sessionId: ID, cwd: "/Users/x/Tech" });
  });
  it.each([
    ["not json", "nope"],
    ["array", "[]"],
    ["non-interactive", rec({ kind: "headless" })],
    ["bad uuid", rec({ sessionId: "abc" })],
    ["non-v4 uuid", rec({ sessionId: "ba1b35f6-3dca-14df-b1c1-3577191339f9" })],
    ["missing cwd", rec({ cwd: undefined })],
    ["relative cwd", rec({ cwd: "Tech" })],
    ["zero pid", rec({ pid: 0 })],
    ["string pid", rec({ pid: "100" })],
  ])("rejects %s", (_n, raw) => {
    expect(parseClaudeRecord(raw)).toBeNull();
  });
});

describe("parsers lower-case the session id", () => {
  it("parseClaudeRecord and parseSessionFile return a lower-case id", () => {
    expect(parseClaudeRecord(rec({ sessionId: ID.toUpperCase() }))?.sessionId).toBe(ID);
    expect(parseSessionFile(rec({ sessionId: ID.toUpperCase() }))?.sessionId).toBe(ID);
  });
});

describe("parseSessionFile", () => {
  it("accepts any kind and needs procStart", () => {
    expect(parseSessionFile(rec({ kind: "headless" }))?.pid).toBe(100);
    expect(parseSessionFile(rec({ procStart: undefined }))).toBeNull();
  });
});

describe("findTabClaude", () => {
  const children = parsePsTable("  1 0\n 50 1\n 60 50\n 61 50\n 70 60\n");
  const read = (table: Record<number, ClaudeRecord>) => (pid: number) => table[pid] ?? null;
  const r = (pid: number): ClaudeRecord => ({ pid, sessionId: ID, cwd: "/a" });

  it("parses the ps table", () => {
    expect(children.get(50)).toEqual([60, 61]);
  });
  it("finds claude at the shell pid (exec claude)", () => {
    expect(findTabClaude(50, children, read({ 50: r(50) }))?.pid).toBe(50);
  });
  it("finds claude at a direct child", () => {
    expect(findTabClaude(50, children, read({ 61: r(61) }))?.pid).toBe(61);
  });
  it("ignores grandchildren", () => {
    expect(findTabClaude(50, children, read({ 70: r(70) }))).toBeNull();
  });
  it("ignores a record whose pid differs from the file it was read at", () => {
    expect(findTabClaude(50, children, read({ 60: r(999) }))).toBeNull();
  });
});

describe("procStart", () => {
  it("parses as UTC", () => {
    expect(parseProcStart("Sun Nov 29 10:38:42 2026")).toBe(Date.UTC(2026, 10, 29, 10, 38, 42));
  });
  it("handles ps's padded day", () => {
    expect(parseProcStart("Sun Nov  9 10:38:42 2026")).toBe(Date.UTC(2026, 10, 9, 10, 38, 42));
  });
  it("matches within 2 s, not beyond", () => {
    expect(startMatches("Sun Nov 29 10:38:42 2026", "Sun Nov 29 10:38:44 2026")).toBe(true);
    expect(startMatches("Sun Nov 29 10:38:42 2026", "Sun Nov 29 10:38:45 2026")).toBe(false);
  });
  it("does not match a different hour (reused pid)", () => {
    expect(startMatches("Sun Nov 29 10:38:42 2026", "Sun Nov 29 12:38:42 2026")).toBe(false);
  });
  it("counts an unknown start as a match", () => {
    expect(startMatches("Sun Nov 29 10:38:42 2026", null)).toBe(true);
  });
});

describe("guardDecision", () => {
  const file = (pid: number, sessionId = ID, procStart = "Sun Nov 29 10:38:42 2026"): SessionFile => ({ pid, sessionId, procStart });
  const probe = (alive: number[], lstart = "Sun Nov 29 10:38:42 2026") => ({
    alive: (pid: number) => alive.includes(pid),
    lstart: () => lstart,
  });

  it("skips when another live pid has the session", () => {
    expect(guardDecision(ID, 5, [file(100)], probe([100]))).toBe("skip");
  });
  it("waits when the live pid is the tab's own Claude", () => {
    expect(guardDecision(ID, 100, [file(100)], probe([100]))).toBe("wait");
  });
  it("resumes when the pid is dead", () => {
    expect(guardDecision(ID, undefined, [file(100)], probe([]))).toBe("go");
  });
  it("resumes when the start time doesn't match (pid reused)", () => {
    expect(guardDecision(ID, undefined, [file(100)], probe([100], "Sun Nov 29 12:00:00 2026"))).toBe("go");
  });
  it("treats an EPERM pid like any live pid (alive() is true for it)", () => {
    expect(guardDecision(ID, undefined, [file(100)], probe([100]))).toBe("skip");
  });
  it("ignores other sessions", () => {
    expect(guardDecision(ID, undefined, [file(100, ID2)], probe([100]))).toBe("go");
  });
  it("skip beats wait when both exist", () => {
    expect(guardDecision(ID, 100, [file(100), file(101)], probe([100, 101]))).toBe("skip");
  });
});

describe("ResumeTracker", () => {
  it("restore + plain prompt before any record keeps the command", () => {
    const t = new ResumeTracker();
    expect(t.onPromptStart()).toBe(false);
  });
  it("record then record gone clears", () => {
    const t = new ResumeTracker();
    t.onRecord();
    expect(t.onRecordGone()).toBe(true);
  });
  it("record gone without a record seen never clears", () => {
    expect(new ResumeTracker().onRecordGone()).toBe(false);
  });
  it("teardown keeps everything", () => {
    const t = new ResumeTracker();
    t.onRecord();
    t.teardown();
    expect(t.onRecordGone()).toBe(false);
    expect(t.onPromptStart()).toBe(false);
    expect(t.onBackstop()).toBe(false);
  });
  it("ignores the restored shell's extra prompt before B", () => {
    const t = new ResumeTracker();
    t.onWrite();
    expect(t.onPromptStart()).toBe(false);
  });
  it("clears when the resumed command ends with no record read (failed resume)", () => {
    const t = new ResumeTracker();
    t.onWrite();
    t.onCommandStart();
    expect(t.onPromptStart()).toBe(true);
  });
  it("clears when the resumed command ends after a record was read", () => {
    const t = new ResumeTracker();
    t.onWrite();
    t.onCommandStart();
    t.onRecord();
    expect(t.onPromptStart()).toBe(true);
  });
  it("keeps the command while the resumed command is still running", () => {
    const t = new ResumeTracker();
    t.onWrite();
    t.onCommandStart();
    t.onRecord();
    expect(t.onBackstop()).toBe(false);
  });
  it("backstop clears when no B and no record by then (bash 3.2, failed resume)", () => {
    const t = new ResumeTracker();
    t.onWrite();
    expect(t.onBackstop()).toBe(true);
  });
  it("backstop keeps a live session that showed a record", () => {
    const t = new ResumeTracker();
    t.onWrite();
    t.onRecord();
    expect(t.onBackstop()).toBe(false);
  });
  it("a typed claude (no write): record then prompt returns clears", () => {
    const t = new ResumeTracker();
    t.onRecord();
    expect(t.onPromptStart()).toBe(true);
  });
  it("B without a write is ignored", () => {
    const t = new ResumeTracker();
    t.onCommandStart();
    t.onRecord();
    expect(t.onRecordGone()).toBe(true);
  });
  it("starts clean after a clear", () => {
    const t = new ResumeTracker();
    t.onWrite();
    t.onCommandStart();
    expect(t.onPromptStart()).toBe(true);
    expect(t.onPromptStart()).toBe(false);
  });
});

describe("makeThrottle", () => {
  it("lets one call through per interval", () => {
    let now = 1000;
    const th = makeThrottle(2000, () => now);
    expect(th()).toBe(true);
    now = 2500;
    expect(th()).toBe(false);
    now = 3000;
    expect(th()).toBe(true);
  });
});

describe("ResumeClaims", () => {
  const holds = (o: { cmd?: string }) => o.cmd !== undefined;
  it("refuses a second tab while the first still holds the session", () => {
    const c = new ResumeClaims<{ cmd?: string }>();
    const a = { cmd: "x" }, b = { cmd: "x" };
    expect(c.claim("s1", a, holds)).toBe(true);
    expect(c.claim("s1", b, holds)).toBe(false);
    expect(c.claim("s1", a, holds)).toBe(true); // the owner may ask again
    expect(c.claim("s2", b, holds)).toBe(true); // other sessions are free
  });
  it("lets another tab in once the owner no longer holds it or released it", () => {
    const c = new ResumeClaims<{ cmd?: string }>();
    const a = { cmd: "x" as string | undefined }, b = { cmd: "x" }, d = { cmd: "x" };
    c.claim("s1", a, holds);
    a.cmd = undefined; // cleared
    expect(c.claim("s1", b, holds)).toBe(true);
    c.release(b);
    expect(c.holdsAny(b)).toBe(false);
    expect(c.claim("s1", d, holds)).toBe(true);
    expect(c.holdsAny(d)).toBe(true);
  });
});

describe("resume command helpers", () => {
  const id = "ba1b35f6-3dca-44df-b1c1-3577191339f9";
  it("round-trips a session id and matches RESUME_CMD_RE", () => {
    expect(resumeCommandFor(id)).toBe(`claude --resume ${id}`);
    expect(sessionIdFromResume(resumeCommandFor(id))).toBe(id);
    expect(RESUME_CMD_RE.test(resumeCommandFor(id))).toBe(true);
    expect(RESUME_CMD_RE.test(`claude --resume ${id}; echo hi`)).toBe(false);
    expect(RESUME_CMD_RE.test("claude --resume nope")).toBe(false);
    // exact lower-case form only: an upper-case id or prefix never matches, resumeCommandFor lower-cases
    expect(RESUME_CMD_RE.test(`claude --resume ${id.toUpperCase()}`)).toBe(false);
    expect(RESUME_CMD_RE.test(`CLAUDE --RESUME ${id}`)).toBe(false);
    expect(resumeCommandFor(id.toUpperCase())).toBe(`claude --resume ${id}`);
  });
  it("normalizeResumeCommand lower-cases the id and insists on the exact prefix", () => {
    const up = `claude --resume ${id.toUpperCase()}`;
    expect(normalizeResumeCommand(up)).toBe(`claude --resume ${id}`);
    expect(normalizeResumeCommand(`claude --resume ${id}`)).toBe(`claude --resume ${id}`);
    expect(normalizeResumeCommand(`CLAUDE --RESUME ${id}`)).toBeUndefined();
    expect(normalizeResumeCommand(`claude --resume ${id}; echo hi`)).toBeUndefined();
    expect(normalizeResumeCommand(`claude --resume ${id}\n`)).toBeUndefined();
    expect(normalizeResumeCommand(` claude --resume ${id}`)).toBeUndefined();
    expect(normalizeResumeCommand("claude --resume nope")).toBeUndefined();
    expect(normalizeResumeCommand("")).toBeUndefined();
    const once = normalizeResumeCommand(up);
    expect(normalizeResumeCommand(once ?? "")).toBe(once);
  });
  it("resumeSupported: setting on and not Windows", () => {
    expect(resumeSupported({ resumeClaudeOnRestore: true }, "darwin")).toBe(true);
    expect(resumeSupported({ resumeClaudeOnRestore: true }, "win32")).toBe(false);
    expect(resumeSupported({ resumeClaudeOnRestore: false }, "linux")).toBe(false);
  });
});

describe("procStart under a non-UTC timezone", () => {
  const ID = "ba1b35f6-3dca-44df-b1c1-3577191339f9";
  const files = [{ pid: 9, sessionId: ID, procStart: "Sun Nov 29 10:38:42 2026" }];
  const probe = (lstart: string) => ({ alive: () => true, lstart: () => lstart });

  it("reads both strings as UTC whatever the machine's zone", () => {
    const before = process.env.TZ;
    process.env.TZ = "Africa/Johannesburg";
    try {
      expect(new Date(2026, 10, 29, 12).getTimezoneOffset()).toBe(-120);
      expect(parseProcStart(files[0].procStart)).toBe(Date.UTC(2026, 10, 29, 10, 38, 42));
      expect(guardDecision(ID, undefined, files, probe("Sun Nov 29 10:38:42 2026"))).toBe("skip");
    } finally {
      if (before === undefined) delete process.env.TZ;
      else process.env.TZ = before;
    }
  });
});
