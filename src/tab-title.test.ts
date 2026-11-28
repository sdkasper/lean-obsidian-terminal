import { describe, it, expect } from "vitest";
import { sanitizeTitle, isDefaultName, folderLabel, displayName } from "./tab-title";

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
  it("title beats folder", () => {
    expect(displayName({ ...base, title: "Topic" }, true)).toBe("Topic");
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
