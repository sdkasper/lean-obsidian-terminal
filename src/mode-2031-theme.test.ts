import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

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
import { ThemeRegistry } from "./theme-registry";

let obsidianDark = false;
beforeEach(() => {
  vi.stubGlobal("activeDocument", { body: { classList: { contains: () => obsidianDark } } });
});
afterEach(() => { vi.unstubAllGlobals(); });

function setup(theme: string, over: { mode2031Scheme?: number; mode2031?: boolean } = {}) {
  const writes: string[] = [];
  const session = {
    color: "", mode2031: true, mode2031Scheme: undefined as number | undefined,
    terminal: { options: {} as Record<string, unknown> },
    pty: { write: (d: string) => { writes.push(d); } },
    ...over,
  };
  const mgr = Object.create(TerminalTabManager.prototype) as Record<string, unknown>;
  mgr.settings = { theme, backgroundColor: "", tabColors: [], tabColorTintsBackground: false };
  mgr.themeRegistry = new ThemeRegistry("");
  mgr.sessions = [session];
  const update = () => (mgr as unknown as { updateTheme(): void }).updateTheme();
  return { session, writes, update, mgr };
}

describe("mode 2031 reports follow the terminal theme", () => {
  it("a dark terminal theme under light Obsidian reports dark", () => {
    obsidianDark = false;
    const t = setup("dracula");
    t.update();
    expect(t.writes).toEqual(["\x1b[?997;1n"]);
  });
  it("a light terminal theme under dark Obsidian reports light", () => {
    obsidianDark = true;
    const t = setup("gruvbox-light");
    t.update();
    expect(t.writes).toEqual(["\x1b[?997;2n"]);
  });
  it("sends nothing when light or dark did not change", () => {
    obsidianDark = true;
    const t = setup("auto", { mode2031Scheme: 1 });
    t.update();
    expect(t.writes).toEqual([]);
  });
  it("sends once per change", () => {
    obsidianDark = true;
    const t = setup("auto", { mode2031Scheme: 1 });
    obsidianDark = false;
    t.update();
    t.update();
    expect(t.writes).toEqual(["\x1b[?997;2n"]);
  });
  it("sends nothing when the program did not turn the mode on", () => {
    obsidianDark = false;
    const t = setup("dracula", { mode2031: false });
    t.update();
    expect(t.writes).toEqual([]);
  });
});
