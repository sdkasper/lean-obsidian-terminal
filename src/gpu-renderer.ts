import type { IDisposable, ITerminalAddon } from "@xterm/xterm";

/** The parts of @xterm/addon-webgl's WebglAddon this module uses. */
export interface GpuRendererAddon extends ITerminalAddon {
  onContextLoss: (listener: () => void) => IDisposable;
  clearTextureAtlas: () => void;
}

/** The parts of an xterm Terminal this module uses. */
export interface GpuTerminal {
  loadAddon: (addon: ITerminalAddon) => void;
  /** Set by `terminal.open()`; holds the canvases the renderer adds. */
  readonly element: HTMLElement | undefined;
}

type ProbeDoc = Pick<Document, "createElement">;

/** The parts of a Document this module uses. */
export type GpuDocument = ProbeDoc & { fonts?: Pick<FontFaceSet, "addEventListener" | "removeEventListener"> };

/**
 * After this many failures (lost GPU context, or a load that threw) a terminal
 * stays on the DOM renderer until it is closed or the setting is turned back on,
 * so a broken driver cannot keep a tab switching renderers (and a failed load,
 * which xterm does not fully undo, cannot repeat on every tab switch).
 */
export const MAX_GPU_FAILURES = 2;

/** Documents (main window, each popout) known to support WebGL2. */
let webgl2Documents = new WeakSet<ProbeDoc>();
/** When a document last failed the probe; it is not probed again for a while. */
let failedProbes = new WeakMap<ProbeDoc, number>();
/** How long a failed probe is trusted before retrying (a GPU process restart is transient). */
export const PROBE_RETRY_MS = 30_000;

/**
 * Probe WebGL2 for a document. WebglAddon registers theme and option listeners and
 * adds a link canvas before it discovers WebGL2 is missing, and a failed load does
 * not undo them, so check up front instead of relying on the throw.
 *
 * Results are cached per document. Success is kept; a failure only for
 * PROBE_RETRY_MS, so a transient one (GPU process restarting) does not disable
 * GPU rendering until restart, and a machine without it is not probed on every
 * tab switch.
 */
export function isWebgl2Supported(doc: ProbeDoc, now = Date.now()): boolean {
  if (webgl2Documents.has(doc)) return true;
  const failedAt = failedProbes.get(doc);
  if (failedAt !== undefined && now - failedAt < PROBE_RETRY_MS) return false;
  let gl: WebGL2RenderingContext | null = null;
  try {
    // A software-only WebGL (SwiftShader) is slower than the DOM renderer.
    gl = doc.createElement("canvas").getContext("webgl2", { failIfMajorPerformanceCaveat: true });
  } catch {
    gl = null;
  }
  if (!gl) {
    failedProbes.set(doc, now);
    return false;
  }
  failedProbes.delete(doc);
  // Release the probe context right away; Chromium caps live WebGL contexts.
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  webgl2Documents.add(doc);
  return true;
}

/** Forget cached probe failures (the user turned the setting back on), or everything (tests). */
export function resetWebgl2Probe(all = true): void {
  failedProbes = new WeakMap<ProbeDoc, number>();
  if (all) webgl2Documents = new WeakSet<ProbeDoc>();
}

type LoseContext = Pick<WEBGL_lose_context, "loseContext">;

function canvasesIn(el: HTMLElement | undefined): HTMLCanvasElement[] {
  return Array.from(el?.querySelectorAll("canvas") ?? []);
}

/**
 * WEBGL_lose_context handles for the WebGL2 contexts of `canvases`. A canvas that
 * already has a context returns it (or null for another type, such as the 2D link
 * layer); every canvas the addon adds has one, so this never creates a context.
 * The extension is fetched now because getExtension returns null once the context
 * is lost.
 */
function loseHandles(canvases: HTMLCanvasElement[]): LoseContext[] {
  const found: LoseContext[] = [];
  for (const canvas of canvases) {
    try {
      const ext = canvas.getContext("webgl2")?.getExtension("WEBGL_lose_context");
      if (ext) found.push(ext);
    } catch {
      // ignore
    }
  }
  return found;
}

function loseAll(handles: LoseContext[]): void {
  for (const h of handles) {
    try {
      h.loseContext();
    } catch {
      // ignore: already lost
    }
  }
}

/**
 * Owns xterm's WebGL renderer for one terminal. The tab manager attaches it only
 * while the tab is visible and detaches it when the tab is hidden or closed, so a
 * terminal view holds at most one WebGL context however many tabs it has.
 * Chromium allows about 16 live contexts per renderer process (shared with graph
 * view, canvas and other plugins) and evicts the oldest past that.
 *
 * Call `attach()` only after `terminal.open()`.
 */
export class GpuRenderer {
  private addon: GpuRendererAddon | undefined;
  private disposables: IDisposable[] = [];
  private contexts: LoseContext[] = [];
  private failures = 0;

  /**
   * `getDoc` is read on every attach, so a view moved to another window probes
   * and watches fonts in its current document.
   */
  constructor(
    private readonly terminal: GpuTerminal,
    private readonly createAddon: () => GpuRendererAddon,
    private readonly getDoc: () => GpuDocument,
  ) {}

  /** Whether the WebGL renderer is currently loaded. */
  get attached(): boolean {
    return this.addon !== undefined;
  }

  /** Give a tab that hit MAX_GPU_FAILURES another chance (the setting was turned on). */
  resetFailures(): void {
    this.failures = 0;
  }

  /** Switch to the WebGL renderer. No-op if already attached, unsupported or given up. */
  attach(): void {
    if (this.addon || this.failures >= MAX_GPU_FAILURES) return;
    const doc = this.getDoc();
    if (!isWebgl2Supported(doc)) return;

    const before = new Set<Element>(canvasesIn(this.terminal.element));
    let addon: GpuRendererAddon | undefined;
    try {
      addon = this.createAddon();
      const loaded = addon;
      this.disposables.push(loaded.onContextLoss(() => {
        // Only react if this addon is still the live one.
        if (this.addon !== loaded) return;
        this.failures++;
        console.warn("Terminal: GPU context lost, using the DOM renderer");
        this.detach();
      }));
      this.terminal.loadAddon(loaded);
    } catch (err) {
      this.failures++;
      this.disposeListeners();
      // A WebglRenderer that throws in its constructor is never registered, so
      // disposing the addon cannot reach it: release any context it created and
      // remove the canvases it appended (its option listeners still leak, which is
      // why failures are capped). Collected before dispose, which may remove a
      // registered renderer's canvas.
      const added = canvasesIn(this.terminal.element).filter((c) => !before.has(c));
      const handles = loseHandles(added);
      // xterm registers an addon before activating it; disposing unregisters it.
      try {
        addon?.dispose();
      } catch {
        // ignore: the DOM renderer is still in place
      }
      loseAll(handles);
      for (const c of added) c.remove();
      console.warn("Terminal: GPU renderer unavailable, using the DOM renderer", err);
      return;
    }
    this.addon = addon;
    this.contexts = loseHandles(canvasesIn(this.terminal.element).filter((c) => !before.has(c)));
    this.watchFonts(addon, doc);
  }

  /** Switch back to the DOM renderer and release the WebGL context right away. */
  detach(): void {
    const addon = this.addon;
    if (!addon) return;
    this.addon = undefined;
    this.disposeListeners();
    try {
      addon.dispose();
    } catch (err) {
      console.warn("Terminal: error while disposing the GPU renderer", err);
    }
    // WebglRenderer.dispose() removes its canvas but never loses the context, so
    // it would count toward Chromium's limit until garbage collected.
    loseAll(this.contexts);
    this.contexts = [];
  }

  /**
   * The glyph atlas is drawn with whatever font is available when the renderer
   * loads. Rebuild it when a font finishes loading later, so fallback glyphs
   * do not stick until something else forces a redraw.
   */
  private watchFonts(addon: GpuRendererAddon, doc: GpuDocument): void {
    const fonts = doc.fonts;
    if (!fonts) return;
    const rebuild = () => {
      if (this.addon === addon) addon.clearTextureAtlas();
    };
    fonts.addEventListener("loadingdone", rebuild);
    // Also covers a font that was already loading when the renderer attached:
    // its loadingdone fires after this listener is in place.
    this.disposables.push({ dispose: () => fonts.removeEventListener("loadingdone", rebuild) });
  }

  private disposeListeners(): void {
    for (const d of this.disposables) {
      try {
        d.dispose();
      } catch {
        // ignore
      }
    }
    this.disposables = [];
  }
}

/**
 * Give the WebGL renderer to the visible tab only. Hidden tabs detach first, so
 * the visible one never pushes the number of live contexts past the limit.
 * Pass `enabled: false` to only detach.
 */
export function syncGpuRenderers(
  sessions: ReadonlyArray<{ id: string; gpu: Pick<GpuRenderer, "attach" | "detach"> }>,
  activeId: string | null,
  enabled: boolean,
): void {
  for (const s of sessions) {
    if (s.id !== activeId) s.gpu.detach();
  }
  for (const s of sessions) {
    if (s.id !== activeId) continue;
    if (enabled) s.gpu.attach();
    else s.gpu.detach();
  }
}
