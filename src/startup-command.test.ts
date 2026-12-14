import { describe, it, expect } from "vitest";
import { pickStartupCommand } from "./startup-command";

describe("pickStartupCommand", () => {
  it("runs the global setting in a fresh tab", () => {
    expect(pickStartupCommand(undefined, "npm run dev")).toBe("npm run dev");
    expect(pickStartupCommand({}, "npm run dev")).toBe("npm run dev");
  });

  it("runs nothing when the global setting is empty", () => {
    expect(pickStartupCommand({}, "")).toBeUndefined();
  });

  it("runs the caller's command in place of the global setting", () => {
    expect(pickStartupCommand({ startupCommand: "claude" }, "npm run dev")).toBe("claude");
    expect(pickStartupCommand({ startupCommand: "claude" }, "")).toBe("claude");
  });

  it("opens a plain shell when the caller passes an empty command", () => {
    expect(pickStartupCommand({ startupCommand: "" }, "npm run dev")).toBeUndefined();
  });

  it("runs nothing in a tab that resumes a Claude session", () => {
    const resumeCommand = "claude --resume 0f8fad5b-d9cb-469f-a165-70867728950e";
    expect(pickStartupCommand({ resumeCommand }, "npm run dev")).toBeUndefined();
    expect(pickStartupCommand({ resumeCommand, startupCommand: "claude" }, "")).toBeUndefined();
  });

  it("skips the global setting in a tab that restores a buffer", () => {
    expect(pickStartupCommand({ bufferSerial: "saved" }, "npm run dev")).toBeUndefined();
  });

  it("runs the caller's command in a tab that restores a buffer", () => {
    expect(pickStartupCommand({ bufferSerial: "saved", startupCommand: "claude" }, "")).toBe("claude");
  });
});
