import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  isWebgl2Supported, loadGpuRenderer, resetWebgl2Probe, type GpuRendererAddon,
} from "./gpu-renderer";

function fakeAddon() {
  let lostListener: (() => void) | undefined;
  const addon = {
    activate: vi.fn(),
    dispose: vi.fn(),
    onContextLoss: vi.fn((listener: () => void) => {
      lostListener = listener;
      return { dispose: vi.fn() };
    }),
  } satisfies GpuRendererAddon;
  return { addon, loseContext: () => lostListener?.() };
}

function fakeDoc(gl: unknown) {
  const getContext = vi.fn(() => gl);
  const doc = { createElement: vi.fn(() => ({ getContext })) };
  return { doc: doc as unknown as Pick<Document, "createElement">, getContext };
}

describe("loadGpuRenderer", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("loads the addon into the terminal", () => {
    const { addon } = fakeAddon();
    const terminal = { loadAddon: vi.fn() };
    loadGpuRenderer(terminal, () => addon);
    expect(terminal.loadAddon).toHaveBeenCalledWith(addon);
    expect(addon.dispose).not.toHaveBeenCalled();
  });

  it("disposes the addon when the GPU context is lost, so xterm falls back to DOM", () => {
    const { addon, loseContext } = fakeAddon();
    loadGpuRenderer({ loadAddon: vi.fn() }, () => addon);
    loseContext();
    expect(addon.dispose).toHaveBeenCalledTimes(1);
  });

  it("unregisters the addon and keeps the DOM renderer when loading throws", () => {
    const { addon } = fakeAddon();
    const terminal = { loadAddon: vi.fn(() => { throw new Error("WebGL2 not supported"); }) };
    expect(() => loadGpuRenderer(terminal, () => addon)).not.toThrow();
    expect(addon.dispose).toHaveBeenCalledTimes(1);
    expect(console.warn).toHaveBeenCalled();
  });
});

describe("isWebgl2Supported", () => {
  beforeEach(() => resetWebgl2Probe());

  it("is false when the browser has no WebGL2", () => {
    expect(isWebgl2Supported(fakeDoc(null).doc)).toBe(false);
  });

  it("is true with WebGL2, releases the probe context and caches the result", () => {
    const loseContext = vi.fn();
    const gl = { getExtension: vi.fn(() => ({ loseContext })) };
    const { doc, getContext } = fakeDoc(gl);
    expect(isWebgl2Supported(doc)).toBe(true);
    expect(isWebgl2Supported(doc)).toBe(true);
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(loseContext).toHaveBeenCalledTimes(1);
  });
});
