import { describe, it, expect } from "vitest";
import { sanitizeTitle, isDefaultName, folderLabel, displayName, stripLeadingSymbols, leadingGlyph } from "./tab-title";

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
