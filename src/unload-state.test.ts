import { describe, it, expect } from "vitest";
import { writeUnloadState, readUnloadState, deleteUnloadState, hasTabs, type UnloadFs } from "./unload-state";

function fakeFs() {
  const files = new Map<string, string>();
  const fs: UnloadFs = {
    writeFileSync: (p, d) => { files.set(p, d); },
    renameSync: (a, b) => { files.set(b, files.get(a) ?? ""); files.delete(a); },
    readFileSync: (p) => { const v = files.get(p); if (v === undefined) throw new Error("ENOENT"); return v; },
    existsSync: (p) => files.has(p),
    rmSync: (p) => { files.delete(p); },
  };
  return { fs, files };
}
const state = (n: number) => ({ tabs: Array.from({ length: n }, () => ({ name: "t", color: "", cwd: "/a" })), activeIndex: 0 });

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
