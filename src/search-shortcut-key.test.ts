import { describe, it, expect, vi, afterEach } from "vitest";

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));
vi.mock("@xterm/addon-web-links", () => ({ WebLinksAddon: class {} }));
vi.mock("@xterm/addon-serialize", () => ({ SerializeAddon: class {} }));
vi.mock("@xterm/addon-search", () => ({ SearchAddon: class {} }));
vi.mock("@xterm/addon-unicode11", () => ({ Unicode11Addon: class {} }));
vi.mock("@xterm/addon-webgl", () => ({ WebglAddon: class {} }));
vi.mock("./settings", () => ({ resolveShellPath: () => "" }));
vi.mock("./paste-confirm-modal", () => ({ PasteConfirmModal: class {} }));
vi.mock("./wikilink-autocomplete", () => ({ WikiLinkAutocomplete: class {} }));
vi.mock("./claude-sessions", () => ({ encodeProjectDir: (s: string) => s }));
vi.mock("obsidian", () => ({ Notice: class {}, App: class {}, FileSystemAdapter: class {}, TFile: class {}, Platform: { isMacOS: false } }));

import { TerminalTabManager } from "./terminal-tab-manager";

afterEach(() => { vi.restoreAllMocks(); });

describe("search shortcut", () => {
  function press(key: string) {
    const toggleSearch = vi.fn();
    let handler: (e: unknown) => boolean = () => true;
    const mgr = Object.create(TerminalTabManager.prototype) as Record<string, unknown>;
    mgr.settings = { searchShortcut: "Ctrl+Shift+F", readlineShortcuts: false };
    mgr.sessions = [{ id: "t1", toggleSearch }];
    mgr.keyHandlers = { dispatch: () => true };
    (TerminalTabManager.prototype as unknown as Record<string, (t: unknown, id: string) => void>)
      .installKeyHandler.call(mgr, { attachCustomKeyEventHandler: (h: (e: unknown) => boolean) => { handler = h; } }, "t1");
    const e = {
      type: "keydown", key, code: `Key${key.toUpperCase()}`, ctrlKey: true, shiftKey: true, altKey: false, metaKey: false,
      preventDefault: vi.fn(), stopPropagation: vi.fn(),
    };
    handler(e);
    return { e, toggleSearch };
  }

  it("stops the matched key press from bubbling", () => {
    const { e, toggleSearch } = press("f");
    expect(toggleSearch).toHaveBeenCalledOnce();
    expect(e.stopPropagation).toHaveBeenCalled();
  });
  it("lets other keys carry on", () => {
    expect(press("g").e.stopPropagation).not.toHaveBeenCalled();
  });
});
