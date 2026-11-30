import { afterAll, describe, it, expect } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import * as realFs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeUnloadState, readUnloadState, deleteUnloadState, hasTabs, type UnloadFs } from "./unload-state";

function fakeFs() {
  const files = new Map<string, string>();
  const writes: Array<{ path: string; flag: string }> = [];
  const fs: UnloadFs = {
    writeFileSync: (p, d, o) => {
      writes.push({ path: p, flag: o.flag });
      if (o.flag === "wx" && files.has(p)) throw new Error("EEXIST");
      files.set(p, d);
    },
    renameSync: (a, b) => { files.set(b, files.get(a) ?? ""); files.delete(a); },
    readFileSync: (p) => { const v = files.get(p); if (v === undefined) throw new Error("ENOENT"); return v; },
    existsSync: (p) => files.has(p),
    rmSync: (p) => { files.delete(p); },
  };
  return { fs, files, writes };
}
const state = (n: number) => ({ tabs: Array.from({ length: n }, () => ({ name: "t", color: "", cwd: "/a" })), activeIndex: 0 });

describe("unload state tmp file", () => {
  const cleanup: string[] = [];
  afterAll(() => { for (const d of cleanup) rmSync(d, { recursive: true, force: true }); });
  it("creates the tmp file exclusively (flag wx)", () => {
    const { fs, writes } = fakeFs();
    writeUnloadState(fs, "/p/unload-state.json", [state(1)]);
    expect(writes).toEqual([{ path: "/p/unload-state.json.tmp", flag: "wx" }]);
  });
  it("replaces a stale tmp file", () => {
    const { fs, files } = fakeFs();
    files.set("/p/unload-state.json.tmp", "stale");
    writeUnloadState(fs, "/p/unload-state.json", [state(1)]);
    expect([...files.keys()]).toEqual(["/p/unload-state.json"]);
    expect(readUnloadState(fs, "/p/unload-state.json")).toHaveLength(1);
  });
  it.skipIf(process.platform === "win32")("does not write through a symlink planted as the tmp file", () => {
    const dir = mkdtempSync(join(tmpdir(), "lot-unload-"));
    cleanup.push(dir);
    const victim = join(dir, "victim");
    writeFileSync(victim, "untouched");
    symlinkSync(victim, join(dir, "unload-state.json.tmp"));
    const target = join(dir, "unload-state.json");
    writeUnloadState(realFs, target, [state(1)]);
    expect(readFileSync(victim, "utf8")).toBe("untouched");
    expect(readUnloadState(realFs as unknown as UnloadFs, target)).toHaveLength(1);
    expect(existsSync(join(dir, "unload-state.json.tmp"))).toBe(false);
  });
});

describe("unload state", () => {
  it("writes via a tmp file and reads back one entry per leaf", () => {
    const { fs, files } = fakeFs();
    writeUnloadState(fs, "/p/unload-state.json", [state(2), state(1)]);
    expect([...files.keys()]).toEqual(["/p/unload-state.json"]);
    expect(readUnloadState(fs, "/p/unload-state.json")).toHaveLength(2);
  });
  it("writes nothing and deletes an old file when there are no terminal leaves", () => {
    const { fs, files } = fakeFs();
    writeUnloadState(fs, "/p/unload-state.json", [state(1)]);
    writeUnloadState(fs, "/p/unload-state.json", []);
    expect(files.size).toBe(0);
  });
  it("drops leaves with no tabs", () => {
    const { fs } = fakeFs();
    writeUnloadState(fs, "/p/unload-state.json", [state(0), {}, null, state(1)]);
    expect(readUnloadState(fs, "/p/unload-state.json")).toHaveLength(1);
  });
  it("returns null when there is no file", () => {
    expect(readUnloadState(fakeFs().fs, "/p/unload-state.json")).toBeNull();
  });
  it("reads a corrupt file as empty so the caller can delete it", () => {
    const { fs, files } = fakeFs();
    files.set("/p/unload-state.json", "{oops");
    expect(readUnloadState(fs, "/p/unload-state.json")).toEqual([]);
  });
  it("deletes", () => {
    const { fs, files } = fakeFs();
    writeUnloadState(fs, "/p/unload-state.json", [state(1)]);
    deleteUnloadState(fs, "/p/unload-state.json");
    expect(files.size).toBe(0);
  });
  it("hasTabs", () => {
    expect(hasTabs(state(1))).toBe(true);
    expect(hasTabs({ tabs: [] })).toBe(false);
  });
});
