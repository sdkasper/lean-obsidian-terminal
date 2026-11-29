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
import { ResumeTracker } from "./claude-resume";

const ID = "ba1b35f6-3dca-44df-b1c1-3577191339f9";
const CMD = `claude --resume ${ID}`;

type Handler = (data: string) => boolean;

function setup(opts: { feature: boolean; sessionFiles?: unknown[]; alive?: number[]; resumePid?: number }) {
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

describe("record discovery (applyClaudeRecord)", () => {
  function tab(over: Record<string, unknown> = {}) {
    const saves = vi.fn();
    const mgr = Object.create(TerminalTabManager.prototype) as Record<string, unknown>;
    mgr.requestSaveLayout = saves;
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
