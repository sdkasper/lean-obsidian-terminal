import { describe, it, expect } from "vitest";
import { sanitizeTitle, titleFrom, clearExitedTitle, isDefaultName, defaultTabName, hasStatusGlyph, renameBoxText, folderLabel, displayName, stripLeadingSymbols, leadingGlyph, parseOsc7 } from "./tab-title";

describe("sanitizeTitle", () => {
  it("removes control characters and escape bytes", () => {
    expect(sanitizeTitle("a\x07b\x1bc\x9fd")).toBe("a b c d");
  });
  it("collapses and trims whitespace", () => {
    expect(sanitizeTitle("  a \t\n  b  ")).toBe("a b");
  });
  it("returns empty for whitespace-only", () => {
    expect(sanitizeTitle(" \x07 \n")).toBe("");
  });
  it("keeps emoji and status glyphs", () => {
    expect(sanitizeTitle("✳ Fix tabs 🚀")).toBe("✳ Fix tabs 🚀");
  });
});

describe("isDefaultName", () => {
  it.each([
    ["Terminal 3", true],
    ["Terminal", false],
    ["Terminal 3a", false],
    ["my tab", false],
  ])("%s -> %s", (n, expected) => {
    expect(isDefaultName(n)).toBe(expected);
  });
});

describe("folderLabel", () => {
  it.each([
    ["/a/b", "b"],
    ["/a/b/", "b"],
    ["C:\\a\\b", "b"],
    ["/", ""],
    ["", ""],
    ["~", ""],
  ])("%j -> %j", (p, expected) => {
    expect(folderLabel(p)).toBe(expected);
  });
});

describe("displayName", () => {
  const base = { name: "Terminal 2", userNamed: false, cwd: "/x/Tech" };
  it("user name beats title", () => {
    expect(displayName({ ...base, name: "mine", userNamed: true, title: "T" }, true)).toBe("mine");
  });
  it("while a session runs, its title shows instead of the tab's own name", () => {
    expect(displayName({ ...base, name: "mine", userNamed: true, title: "\u2810 Topic" }, true)).toBe("\u2810 Topic · Tech");
  });
  it("a session name shows with the live glyph", () => {
    expect(displayName({ ...base, sessionName: "sess", title: "\u2810 Topic" }, true)).toBe("\u2810 sess");
    expect(displayName({ ...base, name: "mine", userNamed: true, sessionName: "sess", title: "\u2733 Topic" }, true)).toBe("\u2733 sess");
  });
  it("after the session, the tab's own name comes back", () => {
    expect(displayName({ ...base, name: "mine", userNamed: true, title: "Tech" }, true)).toBe("mine");
  });
  it("a session name that starts with a glyph doesn't get two", () => {
    expect(displayName({ ...base, sessionName: "\u2733 sess", title: "\u2810 Topic" }, true)).toBe("\u2810 sess");
  });
  it("a session name is ignored when no session is running", () => {
    expect(displayName({ ...base, sessionName: "sess", title: "Tech" }, true)).toBe("Tech");
  });
  it("setting off gives the tab's own name", () => {
    expect(displayName({ ...base, name: "mine", userNamed: true, sessionName: "sess", title: "\u2810 Topic" }, false)).toBe("mine");
  });
  it("title gets the folder appended", () => {
    expect(displayName({ ...base, title: "Topic" }, true)).toBe("Topic · Tech");
  });
  it("title that is the folder name is not repeated", () => {
    expect(displayName({ ...base, title: "Tech" }, true)).toBe("Tech");
  });
  it("title with no folder name stays as is", () => {
    expect(displayName({ ...base, cwd: "/", title: "Topic" }, true)).toBe("Topic");
  });
  it("empty title falls back to folder", () => {
    expect(displayName({ ...base, title: "" }, true)).toBe("Tech");
  });
  it("root cwd falls back to Terminal N", () => {
    expect(displayName({ ...base, cwd: "/" }, true)).toBe("Terminal 2");
  });
  it("setting off gives name", () => {
    expect(displayName({ ...base, title: "Topic" }, false)).toBe("Terminal 2");
  });
});

describe("stripLeadingSymbols", () => {
  it("drops a leading status glyph and space", () => {
    expect(stripLeadingSymbols("\u2810 Fix tab widths")).toBe("Fix tab widths");
    expect(stripLeadingSymbols("\u2733 Fix tab widths")).toBe("Fix tab widths");
  });
  it("keeps text that starts with a letter or digit", () => {
    expect(stripLeadingSymbols("Fix \u2810 widths")).toBe("Fix \u2810 widths");
    expect(stripLeadingSymbols("2 tabs")).toBe("2 tabs");
  });
  it("keeps non-Latin letters", () => {
    expect(stripLeadingSymbols("\u2810 \u00c9t\u00e9")).toBe("\u00c9t\u00e9");
  });
  it("returns empty when only symbols", () => {
    expect(stripLeadingSymbols("\u2733 ")).toBe("");
    expect(stripLeadingSymbols("\u2733")).toBe("");
  });
  it("drops emoji with a variation selector or joiner, and a middle dot", () => {
    expect(stripLeadingSymbols("\u2733\ufe0f x")).toBe("x");
    expect(stripLeadingSymbols("\u{1F469}\u200d\u{1F4BB} x")).toBe("x");
    expect(stripLeadingSymbols("\u00b7 x")).toBe("x");
  });
  it("keeps leading ASCII punctuation and keycap digits", () => {
    expect(stripLeadingSymbols("[WIP] fix")).toBe("[WIP] fix");
    expect(stripLeadingSymbols("#12 fix")).toBe("#12 fix");
    expect(stripLeadingSymbols('"a" b')).toBe('"a" b');
    expect(stripLeadingSymbols("~/proj")).toBe("~/proj");
    expect(stripLeadingSymbols("1\ufe0f\u20e3 x")).toBe("1\ufe0f\u20e3 x");
  });
});

describe("leadingGlyph", () => {
  it("returns the glyph without the space", () => {
    expect(leadingGlyph("\u2810 Topic")).toBe("\u2810");
  });
  it("returns empty for plain text", () => {
    expect(leadingGlyph("Tech")).toBe("");
    expect(leadingGlyph("[WIP] x")).toBe("");
  });
  it("ignores prompt-theme symbols that aren't status glyphs", () => {
    expect(leadingGlyph("\u279c ~")).toBe("");
    expect(leadingGlyph("\u{1F4BB} Tech")).toBe("");
  });
  it("finds the idle star glyph", () => {
    expect(leadingGlyph("\u2733 Topic")).toBe("\u2733");
  });
});

describe("parseOsc7", () => {
  it("returns the path, with or without a host", () => {
    expect(parseOsc7("file://mac.local/Users/j/Tech")).toBe("/Users/j/Tech");
    expect(parseOsc7("file:///Users/j/Tech")).toBe("/Users/j/Tech");
  });
  it("decodes percent-encoded spaces and accepts raw spaces", () => {
    expect(parseOsc7("file:///Users/j/My%20Docs")).toBe("/Users/j/My Docs");
    expect(parseOsc7("file://host/Users/j/My Docs")).toBe("/Users/j/My Docs");
  });
  it("handles the Windows drive form", () => {
    expect(parseOsc7("file:///C:/Users/j")).toBe("C:/Users/j");
    expect(parseOsc7("file://pc/C:/")).toBe("C:/");
  });
  it("keeps the raw text when a % sequence is bad", () => {
    expect(parseOsc7("file:///tmp/100%/x")).toBe("/tmp/100%/x");
  });
  it("ignores anything else", () => {
    expect(parseOsc7("")).toBeUndefined();
    expect(parseOsc7("hello")).toBeUndefined();
    expect(parseOsc7("http://x/y")).toBeUndefined();
    expect(parseOsc7("file://hostonly")).toBeUndefined();
  });
});

describe("displayName with liveCwd", () => {
  it("uses the live folder over the opened-in folder", () => {
    const s = { name: "Terminal 1", title: "Topic", userNamed: false, cwd: "/v", liveCwd: "/v/Tech" };
    expect(displayName(s, true)).toBe("Topic \u00b7 Tech");
    expect(displayName({ ...s, title: undefined }, true)).toBe("Tech");
    expect(displayName({ ...s, liveCwd: undefined }, true)).toBe("Topic \u00b7 v");
  });
});

describe("defaultTabName and hasStatusGlyph", () => {
  it("names tab n and is recognised by isDefaultName", () => {
    expect(defaultTabName(3)).toBe("Terminal 3");
    expect(defaultTabName("4")).toBe("Terminal 4");
    expect(isDefaultName(defaultTabName(5))).toBe(true);
  });
  it("is true only for a leading status glyph", () => {
    expect(hasStatusGlyph("⠐ Topic")).toBe(true);
    expect(hasStatusGlyph("Topic")).toBe(false);
    expect(hasStatusGlyph("➜ prompt")).toBe(false);
    expect(hasStatusGlyph(undefined)).toBe(false);
  });
});

describe("renameBoxText", () => {
  const base = { name: "Terminal 2", userNamed: false, cwd: "/x/Tech" };
  it("a running session starts from its session name, else the bare title", () => {
    expect(renameBoxText({ ...base, title: "⠐ Topic", sessionName: "sess" }, true)).toEqual({ text: "sess", inSession: true });
    expect(renameBoxText({ ...base, title: "⠐ Topic" }, true)).toEqual({ text: "Topic", inSession: true });
  });
  it("a renamed tab at a plain prompt starts from its own name", () => {
    expect(renameBoxText({ ...base, name: "mine", userNamed: true, title: "Tech" }, true)).toEqual({ text: "mine", inSession: false });
  });
  it("an unnamed tab starts from the bare title or the folder, without the suffix", () => {
    expect(renameBoxText({ ...base, title: "Topic" }, true)).toEqual({ text: "Topic", inSession: false });
    expect(renameBoxText(base, true)).toEqual({ text: "Tech", inSession: false });
  });
  it("with titles off it starts from the shown name", () => {
    expect(renameBoxText({ ...base, title: "Topic" }, false)).toEqual({ text: "Terminal 2", inSession: false });
    expect(renameBoxText({ ...base, title: "⠐ Topic" }, false).inSession).toBe(false);
  });
});

describe("titleFrom: shell paths and names are not tab titles", () => {
  const PWSH = "C:\\Program Files\\PowerShell\\7\\pwsh.exe";
  const CMDEXE = "C:\\WINDOWS\\system32\\cmd.exe";
  it.each([
    [PWSH, PWSH],
    ["C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "powershell.exe"],
    [`Administrator: ${PWSH}`, PWSH],
    [`${CMDEXE} - ping  example.com`, CMDEXE],
    ["/bin/zsh", "/bin/zsh"],
    ["zsh", "/bin/zsh"],
    ["pwsh.exe", PWSH],
  ])("drops %j", (title, shell) => {
    expect(titleFrom(title, shell)).toBeUndefined();
  });
  it.each([
    ["\u2733 zsh", "/bin/zsh"],
    ["~/Code/zsh-tools", "/bin/zsh"],
    ["/Users/me/Code", "/bin/zsh"],
    ["vim notes.md", "/bin/zsh"],
    ["Windows PowerShell notes", PWSH],
    ["~/dotfiles/zsh", "/bin/zsh"],
    ["user@host:~/src/zsh", "/bin/zsh"],
  ])("keeps %j", (title, shell) => {
    expect(titleFrom(title, shell)).toBe(title);
  });
});

describe("clearExitedTitle", () => {
  const running = () => ({ title: "\u2733 Fix tabs" as string | undefined, sessionName: "mine" as string | undefined });
  it.each(["A", "D;0", "D;130"])("clears a glyph title and session name on the shell's %j", (mark) => {
    const s = running();
    expect(clearExitedTitle(s, mark)).toBe(true);
    expect(s).toEqual({ title: undefined, sessionName: undefined });
  });
  it.each(["B", "C", "D", "A;redraw=0"])("ignores %j (Claude Code marks its own turns)", (mark) => {
    const s = running();
    expect(clearExitedTitle(s, mark)).toBe(false);
    expect(s).toEqual(running());
  });
  it("leaves a title without a glyph alone", () => {
    const s = { title: "~/Code", sessionName: undefined };
    expect(clearExitedTitle(s, "A")).toBe(false);
    expect(s.title).toBe("~/Code");
  });
});

describe("half-circle status glyphs", () => {
  it.each(["\u25D0", "\u25D1", "\u25D2", "\u25D3"])("%s counts as a status glyph", (g) => {
    expect(leadingGlyph(`${g} Working`)).toBe(g);
  });
});
