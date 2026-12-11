import { describe, it, expect, vi } from "vitest";

vi.mock("obsidian", () => ({ ItemView: class {}, FileSystemAdapter: class {} }));
vi.mock("./terminal-tab-manager", () => ({ TerminalTabManager: class {} }));
vi.mock("./recent-sessions", () => ({ pushRecentSession: vi.fn() }));

import { TerminalView, sanitizeTab } from "./terminal-view";
import { guardDecision, ResumeClaims } from "./claude-resume";
import { sessionIdFromResume } from "./session-state";

function fakeWindow() {
  let nextId = 0;
  const pending = new Map<number, () => void>();
  return {
    setTimeout: vi.fn((callback: () => void) => {
      pending.set(++nextId, callback);
      return nextId;
    }),
    clearTimeout: vi.fn((id: number) => { pending.delete(id); }),
    getComputedStyle: vi.fn(() => ({ visibility: "visible" })),
    run: () => {
      for (const [id, callback] of [...pending]) { pending.delete(id); callback(); }
    },
    pending,
  };
}

function harness() {
  const win = fakeWindow();
  const status = { getBoundingClientRect: () => ({ left: 100, right: 600, top: 770, bottom: 800, width: 500, height: 30 }) };
  const document = {
    querySelector: vi.fn(() => status as typeof status | null),
    body: { classList: { contains: vi.fn(() => false) } },
  };
  const container = {
    win, ownerDocument: document, isConnected: true, style: { paddingBottom: "" },
    getBoundingClientRect: () => ({ left: 0, right: 600, top: 0, bottom: 800, width: 600, height: 800 }),
  };
  const manager = { fitActive: vi.fn(), focusActive: vi.fn(), destroyAll: vi.fn() };
  const observer = { observe: vi.fn(), unobserve: vi.fn(), disconnect: vi.fn() };
  const view = Object.create(TerminalView.prototype) as TerminalView;
  Object.assign(view, { viewContainer: container, plugin: { unloading: false }, tabManager: manager, resizeObserver: observer, resizeTimer: null, resizeWindow: null, statusBarEl: null });
  return { view, container, win, document, manager, observer, status };
}

describe("TerminalView layout lifecycle", () => {
  it("coalesces resize notifications and repaints without stealing focus", () => {
    const h = harness();
    h.view.onResize(); h.view.onResize(); h.view.onResize();
    expect(h.win.pending.size).toBe(1);
    h.win.run();
    expect(h.manager.fitActive).toHaveBeenCalledTimes(1);
    expect(h.manager.focusActive).not.toHaveBeenCalled();
    expect(h.container.style.paddingBottom).toBe("30px");
  });

  it("waits until a pane drag finishes before fitting", () => {
    const h = harness();
    h.document.body.classList.contains.mockReturnValue(true);
    h.view.onResize(); h.win.run();
    expect(h.manager.fitActive).not.toHaveBeenCalled();
    h.document.body.classList.contains.mockReturnValue(false);
    h.win.run();
    expect(h.manager.fitActive).toHaveBeenCalledTimes(1);
  });

  it("rebinds the status observer and cancels the old window timer after migration", () => {
    const h = harness();
    h.view.onResize(); h.win.run();
    h.view.onResize();
    const nextWindow = fakeWindow();
    h.container.win = nextWindow;
    h.container.ownerDocument = { ...h.document, querySelector: vi.fn(() => null) };
    h.view.onResize();
    expect(h.win.pending.size).toBe(0);
    nextWindow.run();
    expect(h.observer.unobserve).toHaveBeenCalledWith(h.status);
    expect(h.container.style.paddingBottom).toBe("0px");
  });

  it("does not reserve space for a hidden status bar", () => {
    const h = harness();
    h.win.getComputedStyle.mockReturnValue({ visibility: "hidden" });
    h.view.onResize(); h.win.run();
    expect(h.container.style.paddingBottom).toBe("0px");
  });

  it("does not fit a detached view", () => {
    const h = harness();
    h.view.onResize(); h.container.isConnected = false; h.win.run();
    expect(h.manager.fitActive).not.toHaveBeenCalled();
  });

  it("cancels queued work and disconnects observers on close", async () => {
    const h = harness();
    h.view.onResize();
    await h.view.onClose();
    h.win.run();
    expect(h.observer.disconnect).toHaveBeenCalledOnce();
    expect(h.win.pending.size).toBe(0);
    expect(h.manager.fitActive).not.toHaveBeenCalled();
    expect(h.manager.destroyAll).toHaveBeenCalledOnce();
    h.view.onResize();
    expect(h.win.pending.size).toBe(0);
  });

  it("passes saveToRecents=false while the plugin unloads", async () => {
    const h = harness();
    (h.view as unknown as { plugin: { unloading: boolean } }).plugin.unloading = true;
    await h.view.onClose();
    expect(h.manager.destroyAll).toHaveBeenCalledWith(false);
  });

  it("saves to recents on a normal close", async () => {
    const h = harness();
    await h.view.onClose();
    expect(h.manager.destroyAll).toHaveBeenCalledWith(true);
  });
});

describe("sanitizeTab resume fields", () => {
  const cmd = "claude --resume ba1b35f6-3dca-44df-b1c1-3577191339f9";
  it("keeps resumeCwd and resumePid with a valid command", () => {
    const t = sanitizeTab({ name: "a", color: "", cwd: "/v", resumeCommand: cmd, resumeCwd: "/v/Tech", resumePid: 42 });
    expect(t.resumeCwd).toBe("/v/Tech");
    expect(t.resumePid).toBe(42);
  });
  it("drops them without a valid command", () => {
    const t = sanitizeTab({ resumeCommand: "rm -rf /", resumeCwd: "/v/Tech", resumePid: 42 });
    expect(t.resumeCommand).toBeUndefined();
    expect(t.resumeCwd).toBeUndefined();
    expect(t.resumePid).toBeUndefined();
  });
  it("stores an upper-case id lower-case and keeps cwd and pid", () => {
    const t = sanitizeTab({ resumeCommand: cmd.toUpperCase().replace("CLAUDE --RESUME", "claude --resume"), resumeCwd: "/v/Tech", resumePid: 42 });
    expect(t.resumeCommand).toBe(cmd);
    expect(t.resumeCwd).toBe("/v/Tech");
    expect(t.resumePid).toBe(42);
  });
  it("drops all three resume fields for an upper-case prefix", () => {
    const t = sanitizeTab({ resumeCommand: cmd.toUpperCase(), resumeCwd: "/v/Tech", resumePid: 42 });
    expect(t.resumeCommand).toBeUndefined();
    expect(t.resumeCwd).toBeUndefined();
    expect(t.resumePid).toBeUndefined();
  });
  it("an upper-case saved id is matched by the guard and the claims like the lower-case one", () => {
    const id = sessionIdFromResume(cmd);
    const upper = sanitizeTab({ resumeCommand: `claude --resume ${id.toUpperCase()}`, resumeCwd: "/v/Tech" });
    const lower = sanitizeTab({ resumeCommand: cmd, resumeCwd: "/v/Tech" });
    const files = [{ pid: 100, sessionId: id, procStart: "Sun Nov 29 10:38:42 2026" }];
    const probe = { alive: (p: number) => p === 100, lstart: () => "Sun Nov 29 10:38:42 2026" };
    const idUp = sessionIdFromResume(upper.resumeCommand ?? "");
    expect(guardDecision(idUp, undefined, files, probe)).toBe(guardDecision(id, undefined, files, probe));
    expect(guardDecision(idUp, undefined, files, probe)).toBe("skip");
    const claims = new ResumeClaims<{ cmd?: string }>();
    const holds = (o: { cmd?: string }) => o.cmd !== undefined;
    expect(claims.claim(sessionIdFromResume(lower.resumeCommand ?? ""), { cmd: "x" }, holds)).toBe(true);
    expect(claims.claim(idUp, { cmd: "x" }, holds)).toBe(false);
  });
  it.each([["relative cwd", { resumeCwd: "Tech" }], ["bad pid", { resumePid: -1 }], ["fractional pid", { resumePid: 1.5 }]])(
    "rejects %s", (_n, extra) => {
      const t = sanitizeTab({ resumeCommand: cmd, ...extra });
      expect(t.resumeCwd ?? t.resumePid).toBeUndefined();
    });
});
