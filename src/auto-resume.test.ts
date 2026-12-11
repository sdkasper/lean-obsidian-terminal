import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/addon-serialize", () => ({ SerializeAddon: class {} }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("./settings", () => ({ resolveShellPath: () => "" }));
vi.mock("./paste-confirm-modal", () => ({ PasteConfirmModal: class {} }));
vi.mock("./wikilink-autocomplete", () => ({ WikiLinkAutocomplete: class {} }));
vi.mock("./claude-sessions", () => ({ encodeProjectDir: (s: string) => s }));
const notices: string[] = [];
vi.mock("obsidian", () => ({
  Notice: class { constructor(m: string) { notices.push(m); } },
  App: class {}, FileSystemAdapter: class {}, TFile: class {},
}));

import { TerminalTabManager } from "./terminal-tab-manager";
import { ResumeTracker, ResumeClaims } from "./claude-resume";

const ID = "ba1b35f6-3dca-44df-b1c1-3577191339f9";
const CMD = `claude --resume ${ID}`;

type Handler = (data: string) => boolean;

function setup(opts: { feature: boolean; sessionFiles?: unknown[]; alive?: number[]; resumePid?: number; claims?: ResumeClaims<unknown> }) {
  const handlers: Handler[] = [];
  const writes: string[] = [];
  const saves = vi.fn();
  const session = {
    resumeCommand: CMD as string | undefined,
    resumeCwd: "/v/Tech" as string | undefined,
    resumePid: opts.resumePid,
    claude: new ResumeTracker(),
    parserDisposables: [] as { dispose: () => void }[],
    pty: { isRunning: true, write: (d: string) => { writes.push(d); } },
  };
  const terminal = {
    parser: { registerOscHandler: (_n: number, h: Handler) => { handlers.push(h); return { dispose: () => {} }; } },
  };
  const mgr = Object.create(TerminalTabManager.prototype) as Record<string, unknown>;
  mgr.settings = { resumeClaudeOnRestore: opts.feature };
  mgr.requestSaveLayout = saves;
  mgr.resumeFeatureOn = () => opts.feature;
  mgr.resumeClaims = opts.claims ?? new ResumeClaims();
  mgr.readSessionFiles = () => opts.sessionFiles ?? [];
  mgr.guardProbe = () => ({ alive: (p: number) => (opts.alive ?? []).includes(p), lstart: () => "Sun Nov 29 10:38:42 2026" });
  (mgr as unknown as { setupAutoResume: (s: unknown, t: unknown) => void }).setupAutoResume = (
    TerminalTabManager.prototype as unknown as Record<string, (s: unknown, t: unknown) => void>
  ).setupAutoResume.bind(mgr);
  (mgr as unknown as { setupAutoResume: (s: unknown, t: unknown) => void }).setupAutoResume(session, terminal);
  const promptA = () => handlers.forEach((h) => h("A"));
  return { session, writes, saves, promptA };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout, setInterval, clearInterval });
  notices.length = 0;
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("auto resume: don't consume", () => {
  it("keeps the command after writing it when the feature is on", () => {
    const h = setup({ feature: true });
    h.promptA();
    expect(h.writes).toEqual([CMD + "\r"]);
    expect(h.session.resumeCommand).toBe(CMD);
    expect(h.session.resumeCwd).toBe("/v/Tech");
  });
  it("consumes it when the feature is off (today's behaviour)", () => {
    const h = setup({ feature: false });
    h.promptA();
    expect(h.writes).toEqual([CMD + "\r"]);
    expect(h.session.resumeCommand).toBeUndefined();
  });
  it("writes once even if A arrives again", () => {
    const h = setup({ feature: true });
    h.promptA(); h.promptA();
    expect(h.writes).toHaveLength(1);
  });
  it("backstop clears a resume that left no trace after 30 s", () => {
    const h = setup({ feature: true });
    h.promptA();
    vi.advanceTimersByTime(30000);
    expect(h.session.resumeCommand).toBeUndefined();
    expect(h.session.resumeCwd).toBeUndefined();
  });
  it("backstop keeps a session whose record was read", () => {
    const h = setup({ feature: true });
    h.promptA();
    h.session.claude.onRecord();
    vi.advanceTimersByTime(30000);
    expect(h.session.resumeCommand).toBe(CMD);
  });
});

describe("auto resume: running-session guard", () => {
  const live = (pid: number) => [{ pid, sessionId: ID, procStart: "Sun Nov 29 10:38:42 2026" }];

  it("skips with a Notice when another live process has the session", () => {
    const h = setup({ feature: true, sessionFiles: live(100), alive: [100] });
    h.promptA();
    expect(h.writes).toEqual([]);
    expect(notices).toEqual(["Claude session still running elsewhere: not resumed."]);
    expect(h.session.resumeCommand).toBe(CMD); // kept: resumes on a later restart
    h.promptA();
    expect(h.writes).toEqual([]); // and the guard doesn't run twice
  });
  it("resumes when the recorded process is dead", () => {
    const h = setup({ feature: true, sessionFiles: live(100), alive: [] });
    h.promptA();
    expect(h.writes).toHaveLength(1);
  });
  it("waits for the tab's own exiting Claude, then resumes once", () => {
    const files = live(100);
    const alive = [100];
    const h = setup({ feature: true, sessionFiles: files, alive, resumePid: 100 });
    h.promptA();
    expect(h.writes).toEqual([]);
    h.promptA(); // A during the wait must not write
    vi.advanceTimersByTime(500);
    expect(h.writes).toEqual([]);
    alive.length = 0; // Claude exited
    vi.advanceTimersByTime(250);
    expect(h.writes).toEqual([CMD + "\r"]);
    vi.advanceTimersByTime(5000);
    expect(h.writes).toHaveLength(1);
  });
  it("gives up after 10 s of waiting with the Notice", () => {
    const h = setup({ feature: true, sessionFiles: live(100), alive: [100], resumePid: 100 });
    h.promptA();
    vi.advanceTimersByTime(10500);
    expect(h.writes).toEqual([]);
    expect(notices).toHaveLength(1);
    expect(h.session.resumeCommand).toBe(CMD);
  });
});

describe("auto resume: two tabs on one session", () => {
  it("only the first tab to reach its prompt resumes; the second gets the Notice", () => {
    const claims = new ResumeClaims<unknown>();
    const a = setup({ feature: true, claims });
    const b = setup({ feature: true, claims });
    a.promptA();
    b.promptA();
    expect(a.writes).toEqual([CMD + "\r"]);
    expect(b.writes).toEqual([]);
    expect(notices).toEqual(["Claude session still running elsewhere: not resumed."]);
    expect(b.session.resumeCommand).toBe(CMD);
  });
  it("a tab whose resume was cleared doesn't block another", () => {
    const claims = new ResumeClaims<unknown>();
    const a = setup({ feature: true, claims });
    const b = setup({ feature: true, claims });
    a.promptA();
    a.session.resumeCommand = undefined;
    b.promptA();
    expect(b.writes).toEqual([CMD + "\r"]);
    expect(notices).toEqual([]);
  });
  it("the tab's own exiting Claude: the waiting tab keeps its claim, a second tab is refused", () => {
    const claims = new ResumeClaims<unknown>();
    const files = [{ pid: 100, sessionId: ID, procStart: "Sun Nov 29 10:38:42 2026" }];
    const alive = [100];
    const a = setup({ feature: true, claims, sessionFiles: files, alive, resumePid: 100 });
    const b = setup({ feature: true, claims, sessionFiles: files, alive, resumePid: 200 });
    a.promptA(); // waits for pid 100
    alive.length = 0; // the old Claude is gone before a's next tick: the guard says go for both
    b.promptA(); // only a's claim stops b
    expect(b.writes).toEqual([]);
    vi.advanceTimersByTime(250);
    expect(a.writes).toEqual([CMD + "\r"]);
    expect(b.writes).toEqual([]);
    expect(notices).toHaveLength(1);
  });
  it("a skipped tab releases only its own claim", () => {
    const claims = new ResumeClaims<unknown>();
    const a = setup({ feature: true, claims });
    const b = setup({ feature: true, claims });
    const c = setup({ feature: true, claims });
    a.promptA();
    b.promptA();
    c.promptA();
    expect(c.writes).toEqual([]);
    expect(claims.holdsAny(a.session)).toBe(true);
  });
  it("clearResume and teardown release the claim", () => {
    const claims = new ResumeClaims<unknown>();
    const a = setup({ feature: true, claims });
    a.promptA();
    expect(claims.holdsAny(a.session)).toBe(true);
    const proto = TerminalTabManager.prototype as unknown as Record<string, (s: unknown) => void>;
    const mgr = { resumeClaims: claims, requestSaveLayout: () => {} };
    proto.clearResume.call(mgr, a.session);
    expect(claims.holdsAny(a.session)).toBe(false);

    const b = setup({ feature: true, claims });
    b.promptA();
    expect(claims.holdsAny(b.session)).toBe(true);
    const torn = {
      ...b.session, autocomplete: undefined, parserDisposables: [],
      pty: { kill: () => {} }, terminal: { dispose: () => {} },
      containerEl: { remove: () => {} }, dragLabel: { remove: () => {} },
    };
    claims.release(b.session);
    claims.claim(ID, torn, () => true);
    proto.teardownSession.call(mgr, torn);
    expect(claims.holdsAny(torn)).toBe(false);
  });
  it("a torn-down tab doesn't block another", () => {
    const claims = new ResumeClaims<unknown>();
    const a = setup({ feature: true, claims });
    const b = setup({ feature: true, claims });
    a.promptA();
    a.session.claude.teardown();
    b.promptA();
    expect(b.writes).toEqual([CMD + "\r"]);
  });
});

describe("record discovery (applyClaudeRecord)", () => {
  function tab(over: Record<string, unknown> = {}) {
    const saves = vi.fn();
    const mgr = Object.create(TerminalTabManager.prototype) as Record<string, unknown>;
    mgr.requestSaveLayout = saves;
    mgr.resumeClaims = new ResumeClaims();
    mgr.clearResume = (TerminalTabManager.prototype as unknown as Record<string, unknown>).clearResume;
    mgr.recordIsResumable = () => true;
    const session = {
      resumeCommand: undefined as string | undefined, resumeCwd: undefined as string | undefined,
      resumePid: undefined as number | undefined, claude: new ResumeTracker(), pty: { pid: 50 }, ...over,
    };
    const rec = { pid: 60, sessionId: ID, cwd: "/v/Tech" };
    mgr.readClaudeRecord = (pid: number) => (pid === 60 ? rec : null);
    const apply = (table: Map<number, number[]>) =>
      (TerminalTabManager.prototype as unknown as Record<string, (s: unknown, t: unknown) => void>)
        .applyClaudeRecord.call(mgr, session, table);
    return { session, apply, saves, mgr };
  }

  it("releases the tab's claim once its record is read (the guard covers it from then on)", () => {
    const t = tab({ resumeCommand: CMD });
    const claims = new ResumeClaims<unknown>();
    t.mgr.resumeClaims = claims;
    claims.claim(ID, t.session, () => true);
    t.apply(new Map([[50, [60]]]));
    expect(claims.holdsAny(t.session)).toBe(false);
  });
  it("stores the session of a direct child and saves the layout", () => {
    const t = tab();
    t.apply(new Map([[50, [60]]]));
    expect(t.session.resumeCommand).toBe(CMD);
    expect(t.session.resumeCwd).toBe("/v/Tech");
    expect(t.session.resumePid).toBe(60);
    expect(t.saves).toHaveBeenCalledOnce();
  });
  it("does not save again when nothing changed", () => {
    const t = tab();
    t.apply(new Map([[50, [60]]]));
    t.apply(new Map([[50, [60]]]));
    expect(t.saves).toHaveBeenCalledOnce();
  });
  it("clears after the record was seen and then went away", () => {
    const t = tab();
    t.apply(new Map([[50, [60]]]));
    t.apply(new Map());
    expect(t.session.resumeCommand).toBeUndefined();
    expect(t.session.resumePid).toBeUndefined();
  });
  it("an unreadable record while the pid is still a child does not clear", () => {
    const t = tab();
    t.apply(new Map([[50, [60]]]));
    t.mgr.readClaudeRecord = () => null; // half-written file
    t.apply(new Map([[50, [60]]]));
    expect(t.session.resumeCommand).toBe(CMD);
  });
  it("a restored resume is kept while no record has been seen yet", () => {
    const t = tab({ resumeCommand: CMD, resumeCwd: "/v/Tech", resumePid: 7 });
    t.apply(new Map());
    expect(t.session.resumeCommand).toBe(CMD);
  });
  it("ignores a record whose transcript is missing", () => {
    const t = tab();
    t.mgr.recordIsResumable = () => false;
    t.apply(new Map([[50, [60]]]));
    expect(t.session.resumeCommand).toBeUndefined();
  });
});

describe("planResumeSpawn normalises every incoming resume command", () => {
  type Plan = (o: unknown, cwd: string, isDir: (p: string) => boolean) => {
    resume: { resumeCommand?: string; resumeCwd?: string; resumePid?: number };
    sessionCwd: string;
  };
  const plan = (command: string | undefined, feature = true) => {
    const mgr = Object.create(TerminalTabManager.prototype) as Record<string, unknown>;
    mgr.resumeFeatureOn = () => feature;
    mgr.cwd = "/v";
    const fn = (TerminalTabManager.prototype as unknown as { planResumeSpawn: Plan }).planResumeSpawn;
    return fn.call(mgr, { resumeCommand: command, resumeCwd: "/v/Tech", resumePid: 7 }, "/v", () => true);
  };
  beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => undefined); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("keeps a lower-case command and its folder and pid", () => {
    const r = plan(CMD);
    expect(r.resume.resumeCommand).toBe(CMD);
    expect(r.resume.resumeCwd).toBe("/v/Tech");
    expect(r.resume.resumePid).toBe(7);
    expect(notices).toEqual([]);
  });
  it("lower-cases an upper-case id (the obsidian:// link path)", () => {
    expect(plan(`claude --resume ${ID.toUpperCase()}`).resume.resumeCommand).toBe(CMD);
  });
  it.each([
    ["an upper-case prefix", `CLAUDE --RESUME ${ID}`],
    ["a non-v4 id", "claude --resume ba1b35f6-3dca-14df-b1c1-3577191339f9"],
    ["an injected command", `${CMD}; echo hi`],
    ["a non-string value (hand-edited data.json)", 123 as unknown as string],
  ])("drops %s with a Notice and clears the folder and pid", (_n, command) => {
    const r = plan(command);
    expect(r.resume.resumeCommand).toBeUndefined();
    expect(r.resume.resumeCwd).toBeUndefined();
    expect(r.resume.resumePid).toBeUndefined();
    expect(r.sessionCwd).toBe("/v");
    expect(notices).toEqual(["Claude session ID not valid. Not resumed."]);
  });
  it("leaves a tab with no resume command alone", () => {
    const r = plan(undefined);
    expect(r.resume.resumeCommand).toBeUndefined();
    expect(notices).toEqual([]);
  });
});

describe("a resume folder that is not available", () => {
  type Plan = (o: unknown, cwd: string, isDir: (p: string) => boolean) => {
    resume: { resumeCommand?: string; resumeCwd?: string; resumePid?: number };
    sessionCwd: string;
    autoRun?: boolean;
  };
  const plan = (isDir: (p: string) => boolean, feature = true) => {
    const mgr = Object.create(TerminalTabManager.prototype) as Record<string, unknown>;
    mgr.resumeFeatureOn = () => feature;
    mgr.cwd = "/v";
    const fn = (TerminalTabManager.prototype as unknown as { planResumeSpawn: Plan }).planResumeSpawn;
    return fn.call(mgr, { resumeCommand: CMD, resumeCwd: "/Volumes/late", resumePid: 7 }, "/v", isDir);
  };
  beforeEach(() => { vi.spyOn(console, "warn").mockImplementation(() => undefined); });
  afterEach(() => { vi.restoreAllMocks(); });

  it("keeps the stored resume, skips only this run and shows the Notice", () => {
    const r = plan(() => false);
    expect(r.resume).toEqual({ resumeCommand: CMD, resumeCwd: "/Volumes/late", resumePid: 7 });
    expect(r.autoRun).toBe(false);
    expect(r.sessionCwd).toBe("/v");
    expect(notices).toEqual(["Claude folder not available: /Volumes/late. Not resumed."]);
  });
  it("runs the resume when the folder is there", () => {
    expect(plan(() => true).autoRun).toBe(true);
  });
  it("gives a command with no folder (picker, link) the tab's, so turning the setting off drops it", () => {
    const mgr = Object.create(TerminalTabManager.prototype) as Record<string, unknown>;
    mgr.resumeFeatureOn = () => true;
    mgr.cwd = "/v";
    const fn = (TerminalTabManager.prototype as unknown as { planResumeSpawn: Plan }).planResumeSpawn;
    const first = fn.call(mgr, { resumeCommand: CMD, cwd: "/v/Tech" }, "/v/Tech", () => true);
    expect(first.resume.resumeCwd).toBe("/v/Tech");
    expect(first.autoRun).toBe(true);
    mgr.resumeFeatureOn = () => false;
    const later = fn.call(mgr, first.resume, "/v/Tech", () => true);
    expect(later.resume.resumeCommand).toBeUndefined();
  });
  it("drops a tracked resume on restore when the setting is off", () => {
    const r = plan(() => true, false);
    expect(r.resume.resumeCommand).toBeUndefined();
    expect(notices).toEqual([]);
  });
});

describe("setting turned off while tabs are tracked", () => {
  function tracked(feature: boolean) {
    const handlers: Handler[] = [];
    const mgr = Object.create(TerminalTabManager.prototype) as Record<string, unknown>;
    const session = {
      resumeCommand: CMD as string | undefined, resumeCwd: "/v/Tech" as string | undefined,
      resumePid: 60 as number | undefined, claude: new ResumeTracker(), pty: { pid: 50 },
      parserDisposables: [] as unknown[],
    };
    let titleChange = () => {};
    const terminal = {
      parser: { registerOscHandler: (_n: number, h: Handler) => { handlers.push(h); return { dispose: () => {} }; } },
      onTitleChange: (cb: () => void) => { titleChange = cb; return { dispose: () => {} }; },
    };
    const readPsTable = vi.fn(() => Promise.resolve(new Map<number, number[]>()));
    mgr.resumeFeatureOn = () => feature;
    mgr.requestSaveLayout = vi.fn();
    mgr.resumeClaims = new ResumeClaims();
    mgr.sessions = [session];
    mgr.claudePollThrottle = () => true;
    mgr.startClaudePoller = () => {};
    mgr.readPsTable = readPsTable;
    mgr.readClaudeRecord = () => null;
    (TerminalTabManager.prototype as unknown as Record<string, (s: unknown, t: unknown) => void>)
      .installClaudeTracking.call(mgr, session, terminal);
    const poll = () => (TerminalTabManager.prototype as unknown as { pollClaude: () => Promise<void> }).pollClaude.call(mgr);
    return { session, handlers, poll, readPsTable, titleChange: () => titleChange() };
  }

  it("the poller runs no ps and drops what it had collected", async () => {
    const t = tracked(false);
    await t.poll();
    expect(t.readPsTable).not.toHaveBeenCalled();
    expect(t.session.resumeCommand).toBeUndefined();
    expect(t.session.resumeCwd).toBeUndefined();
  });
  it("keeps a one-off resume command that has no stored folder", async () => {
    const t = tracked(false);
    t.session.resumeCwd = undefined;
    await t.poll();
    expect(t.session.resumeCommand).toBe(CMD);
  });
  it("the OSC 133 handler ignores prompt marks", () => {
    const t = tracked(false);
    t.session.claude.onRecord();
    t.handlers.forEach((h) => h("A"));
    expect(t.session.resumeCommand).toBe(CMD);
  });
  it("still polls when the setting is on", async () => {
    const t = tracked(true);
    await t.poll();
    expect(t.readPsTable).toHaveBeenCalledOnce();
  });
});
