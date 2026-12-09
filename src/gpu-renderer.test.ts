import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  GpuRenderer, MAX_GPU_FAILURES, PROBE_RETRY_MS, isWebgl2Supported, resetWebgl2Probe, syncGpuRenderers,
  type GpuDocument, type GpuRendererAddon, type GpuTerminal,
} from "./gpu-renderer";

function fakeGl() {
  const loseContext = vi.fn();
  return { gl: { getExtension: vi.fn(() => ({ loseContext })) }, loseContext };
}

function fakeAddon() {
  let lostListener: (() => void) | undefined;
  const lossSub = { dispose: vi.fn() };
  const addon = {
    activate: vi.fn(),
    dispose: vi.fn(),
    clearTextureAtlas: vi.fn(),
    onContextLoss: vi.fn((listener: () => void) => {
      lostListener = listener;
      return lossSub;
    }),
  } satisfies GpuRendererAddon;
  return { addon, lossSub, loseContext: () => lostListener?.() };
}

/**
 * A terminal whose loadAddon adds a WebGL canvas and a 2D canvas, like WebglAddon.
 * An existing canvas (from before the load) must be left alone.
 */
function fakeTerminal(opts: { throwOnLoad?: boolean; throwAfterCanvases?: boolean } = {}) {
  const renderer = fakeGl();
  type FakeCanvas = { getContext: ReturnType<typeof vi.fn>; remove: () => void };
  const canvases: FakeCanvas[] = [];
  const addCanvas = (getContext: FakeCanvas["getContext"]) => {
    const c: FakeCanvas = { getContext, remove: () => { canvases.splice(canvases.indexOf(c), 1); } };
    canvases.push(c);
  };
  addCanvas(vi.fn(() => { throw new Error("pre-existing canvas must not be touched"); }));
  const element = { querySelectorAll: vi.fn(() => [...canvases]) };
  const terminal = {
    element: element as unknown as HTMLElement,
    loadAddon: vi.fn(() => {
      if (opts.throwOnLoad) throw new Error("WebGL2 not supported");
      addCanvas(vi.fn(() => null)); // link layer: 2D context
      addCanvas(vi.fn((type: string) => (type === "webgl2" ? renderer.gl : null)));
      // Like a WebglRenderer whose shader setup throws after appending its canvas.
      if (opts.throwAfterCanvases) throw new Error("shader compile failed");
    }),
  } satisfies GpuTerminal;
  return { terminal, rendererLoseContext: renderer.loseContext, canvasCount: () => canvases.length };
}

function fakeDoc(gl: unknown = fakeGl().gl) {
  const getContext = vi.fn(() => gl);
  const listeners = new Set<() => void>();
  const fonts = {
    addEventListener: vi.fn((_t: string, l: () => void) => { listeners.add(l); }),
    removeEventListener: vi.fn((_t: string, l: () => void) => { listeners.delete(l); }),
  };
  const doc = { createElement: vi.fn(() => ({ getContext })), fonts };
  return {
    doc: doc as unknown as GpuDocument,
    getContext,
    fontsLoaded: () => { for (const l of [...listeners]) l(); },
    listenerCount: () => listeners.size,
  };
}

describe("GpuRenderer", () => {
  beforeEach(() => {
    resetWebgl2Probe();
    vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  it("loads the addon on attach, once", () => {
    const { addon } = fakeAddon();
    const { terminal } = fakeTerminal();
    const gpu = new GpuRenderer(terminal, () => addon, () => fakeDoc().doc);
    gpu.attach();
    gpu.attach();
    expect(terminal.loadAddon).toHaveBeenCalledTimes(1);
    expect(terminal.loadAddon).toHaveBeenCalledWith(addon);
    expect(gpu.attached).toBe(true);
    expect(addon.dispose).not.toHaveBeenCalled();
  });

  it("does not load the addon when WebGL2 is unavailable", () => {
    const create = vi.fn(() => fakeAddon().addon);
    const { terminal } = fakeTerminal();
    const gpu = new GpuRenderer(terminal, create, () => fakeDoc(null).doc);
    gpu.attach();
    expect(create).not.toHaveBeenCalled();
    expect(terminal.loadAddon).not.toHaveBeenCalled();
    expect(gpu.attached).toBe(false);
  });

  it("detach loses the context with the extension fetched at attach time", () => {
    const { addon } = fakeAddon();
    const { terminal, rendererLoseContext } = fakeTerminal();
    const gpu = new GpuRenderer(terminal, () => addon, () => fakeDoc().doc);
    gpu.attach();
    // Once a context is lost, getExtension returns null.
    for (const c of (terminal.element as unknown as { querySelectorAll: () => { getContext: ReturnType<typeof vi.fn> }[] }).querySelectorAll()) {
      c.getContext.mockImplementation(() => ({ getExtension: () => null }));
    }
    gpu.detach();
    expect(rendererLoseContext).toHaveBeenCalledTimes(1);
  });

  it("detach disposes the addon and loses only the renderer's WebGL context", () => {
    const { addon, lossSub } = fakeAddon();
    const { terminal, rendererLoseContext } = fakeTerminal();
    const gpu = new GpuRenderer(terminal, () => addon, () => fakeDoc().doc);
    gpu.attach();
    gpu.detach();
    expect(addon.dispose).toHaveBeenCalledTimes(1);
    expect(lossSub.dispose).toHaveBeenCalled();
    expect(rendererLoseContext).toHaveBeenCalledTimes(1);
    expect(gpu.attached).toBe(false);
    gpu.detach();
    expect(addon.dispose).toHaveBeenCalledTimes(1);
  });

  it("can attach again after a detach", () => {
    const { terminal } = fakeTerminal();
    const create = vi.fn(() => fakeAddon().addon);
    const gpu = new GpuRenderer(terminal, create, () => fakeDoc().doc);
    gpu.attach();
    gpu.detach();
    gpu.attach();
    expect(create).toHaveBeenCalledTimes(2);
    expect(gpu.attached).toBe(true);
  });

  it("falls back to DOM when the GPU context is lost, gives up after repeated losses, and can be reset", () => {
    const { terminal } = fakeTerminal();
    const made: ReturnType<typeof fakeAddon>[] = [];
    const create = vi.fn(() => { const a = fakeAddon(); made.push(a); return a.addon; });
    const gpu = new GpuRenderer(terminal, create, () => fakeDoc().doc);
    for (let i = 0; i < MAX_GPU_FAILURES; i++) {
      gpu.attach();
      made[i].loseContext();
      expect(made[i].addon.dispose).toHaveBeenCalledTimes(1);
      expect(gpu.attached).toBe(false);
    }
    gpu.attach();
    expect(create).toHaveBeenCalledTimes(MAX_GPU_FAILURES);
    expect(gpu.attached).toBe(false);

    gpu.resetFailures();
    gpu.attach();
    expect(gpu.attached).toBe(true);
  });

  it("stops retrying after repeated failed loads", () => {
    const { terminal } = fakeTerminal({ throwOnLoad: true });
    const create = vi.fn(() => fakeAddon().addon);
    const gpu = new GpuRenderer(terminal, create, () => fakeDoc().doc);
    for (let i = 0; i < MAX_GPU_FAILURES + 3; i++) gpu.attach();
    expect(create).toHaveBeenCalledTimes(MAX_GPU_FAILURES);
  });

  it("removes canvases and loses contexts left behind by a load that threw midway", () => {
    const { addon } = fakeAddon();
    const { terminal, rendererLoseContext, canvasCount } = fakeTerminal({ throwAfterCanvases: true });
    const gpu = new GpuRenderer(terminal, () => addon, () => fakeDoc().doc);
    gpu.attach();
    expect(rendererLoseContext).toHaveBeenCalledTimes(1);
    expect(canvasCount()).toBe(1); // only the pre-existing canvas
    expect(gpu.attached).toBe(false);
  });

  it("resolves the document on every attach", () => {
    const { terminal } = fakeTerminal();
    const docs = [fakeDoc(null), fakeDoc()];
    let i = 0;
    const gpu = new GpuRenderer(terminal, () => fakeAddon().addon, () => docs[i].doc);
    gpu.attach();
    expect(gpu.attached).toBe(false);
    i = 1;
    gpu.attach();
    expect(gpu.attached).toBe(true);
  });

  it("ignores a context loss from an addon that was already detached", () => {
    const { terminal } = fakeTerminal();
    const first = fakeAddon();
    const second = fakeAddon();
    const addons = [first.addon, second.addon];
    const gpu = new GpuRenderer(terminal, () => addons.shift()!, () => fakeDoc().doc);
    gpu.attach();
    gpu.detach();
    gpu.attach();
    first.loseContext();
    expect(gpu.attached).toBe(true);
    expect(second.addon.dispose).not.toHaveBeenCalled();
  });

  it("keeps the DOM renderer when loading throws", () => {
    const { addon, lossSub } = fakeAddon();
    const { terminal } = fakeTerminal({ throwOnLoad: true });
    const gpu = new GpuRenderer(terminal, () => addon, () => fakeDoc().doc);
    expect(() => gpu.attach()).not.toThrow();
    expect(addon.dispose).toHaveBeenCalledTimes(1);
    expect(lossSub.dispose).toHaveBeenCalled();
    expect(gpu.attached).toBe(false);
    expect(console.warn).toHaveBeenCalled();
  });

  it("keeps the DOM renderer when creating the addon throws", () => {
    const { terminal } = fakeTerminal();
    const gpu = new GpuRenderer(terminal, () => { throw new Error("boom"); }, () => fakeDoc().doc);
    expect(() => gpu.attach()).not.toThrow();
    expect(terminal.loadAddon).not.toHaveBeenCalled();
    expect(gpu.attached).toBe(false);
  });

  it("does not throw when dispose throws after a failed load", () => {
    const { addon } = fakeAddon();
    addon.dispose.mockImplementation(() => { throw new Error("dispose failed"); });
    const { terminal } = fakeTerminal({ throwOnLoad: true });
    const gpu = new GpuRenderer(terminal, () => addon, () => fakeDoc().doc);
    expect(() => gpu.attach()).not.toThrow();
  });

  it("does not throw when dispose throws on detach, and still releases the context", () => {
    const { addon } = fakeAddon();
    const { terminal, rendererLoseContext } = fakeTerminal();
    const gpu = new GpuRenderer(terminal, () => addon, () => fakeDoc().doc);
    gpu.attach();
    addon.dispose.mockImplementation(() => { throw new Error("dispose failed"); });
    expect(() => gpu.detach()).not.toThrow();
    expect(rendererLoseContext).toHaveBeenCalledTimes(1);
    expect(gpu.attached).toBe(false);
  });

  it("rebuilds the glyph atlas when a font finishes loading, only while attached", () => {
    const { addon } = fakeAddon();
    const { terminal } = fakeTerminal();
    const d = fakeDoc();
    const gpu = new GpuRenderer(terminal, () => addon, () => d.doc);
    gpu.attach();
    d.fontsLoaded();
    expect(addon.clearTextureAtlas).toHaveBeenCalledTimes(1);
    gpu.detach();
    expect(d.listenerCount()).toBe(0);
    d.fontsLoaded();
    expect(addon.clearTextureAtlas).toHaveBeenCalledTimes(1);
  });
});

describe("syncGpuRenderers", () => {
  function session(id: string, log: string[]) {
    return {
      id,
      gpu: { attach: vi.fn(() => log.push(`attach ${id}`)), detach: vi.fn(() => log.push(`detach ${id}`)) },
    };
  }

  it("attaches only the active tab, after hidden tabs detach", () => {
    const log: string[] = [];
    const sessions = [session("a", log), session("b", log), session("c", log)];
    syncGpuRenderers(sessions, "b", true);
    expect(log).toEqual(["detach a", "detach c", "attach b"]);
  });

  it("detaches every tab when the setting is off", () => {
    const log: string[] = [];
    const sessions = [session("a", log), session("b", log)];
    syncGpuRenderers(sessions, "b", false);
    expect(sessions[1].gpu.attach).not.toHaveBeenCalled();
    expect(log).toEqual(["detach a", "detach b"]);
  });

  it("detaches every tab when no tab is active", () => {
    const log: string[] = [];
    syncGpuRenderers([session("a", log)], null, true);
    expect(log).toEqual(["detach a"]);
  });
});

describe("isWebgl2Supported", () => {
  beforeEach(() => resetWebgl2Probe());

  it("is false when the browser has no WebGL2", () => {
    expect(isWebgl2Supported(fakeDoc(null).doc)).toBe(false);
  });

  it("is false when getContext throws", () => {
    const doc = { createElement: () => ({ getContext: () => { throw new Error("gpu"); } }) };
    expect(isWebgl2Supported(doc as unknown as GpuDocument)).toBe(false);
  });

  it("is true with WebGL2, releases the probe context and caches the result per document", () => {
    const { gl, loseContext } = fakeGl();
    const { doc, getContext } = fakeDoc(gl);
    expect(isWebgl2Supported(doc)).toBe(true);
    expect(isWebgl2Supported(doc)).toBe(true);
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(loseContext).toHaveBeenCalledTimes(1);

    const popout = fakeDoc(gl);
    expect(isWebgl2Supported(popout.doc)).toBe(true);
    expect(popout.getContext).toHaveBeenCalledTimes(1);
  });

  it("caches a failure only briefly, so a transient one is retried", () => {
    const { gl } = fakeGl();
    let result: unknown = null;
    const getContext = vi.fn(() => result);
    const doc = { createElement: () => ({ getContext }) } as unknown as GpuDocument;
    expect(isWebgl2Supported(doc, 0)).toBe(false);
    result = gl;
    expect(isWebgl2Supported(doc, PROBE_RETRY_MS - 1)).toBe(false);
    expect(getContext).toHaveBeenCalledTimes(1);
    expect(isWebgl2Supported(doc, PROBE_RETRY_MS)).toBe(true);
    expect(getContext).toHaveBeenCalledTimes(2);
  });

  it("forgets failures, but keeps successes, on a partial reset", () => {
    const bad = fakeDoc(null);
    const good = fakeDoc();
    expect(isWebgl2Supported(bad.doc, 0)).toBe(false);
    expect(isWebgl2Supported(good.doc, 0)).toBe(true);
    resetWebgl2Probe(false);
    expect(isWebgl2Supported(bad.doc, 1)).toBe(false);
    expect(isWebgl2Supported(good.doc, 1)).toBe(true);
    expect(bad.getContext).toHaveBeenCalledTimes(2);
    expect(good.getContext).toHaveBeenCalledTimes(1);
  });
});
