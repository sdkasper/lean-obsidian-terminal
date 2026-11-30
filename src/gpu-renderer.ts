import type { IDisposable, ITerminalAddon } from "@xterm/xterm";

/** The parts of @xterm/addon-webgl's WebglAddon this module uses. */
export interface GpuRendererAddon extends ITerminalAddon {
  onContextLoss: (listener: () => void) => IDisposable;
}

let webgl2Supported: boolean | undefined;

/**
 * Probe WebGL2 once per session. WebglAddon registers theme and option listeners and
 * adds a link canvas before it discovers WebGL2 is missing, and a failed load does
 * not undo them, so check up front instead of relying on the throw.
 */
export function isWebgl2Supported(doc: Pick<Document, "createElement">): boolean {
  if (webgl2Supported === undefined) {
    const gl = doc.createElement("canvas").getContext("webgl2");
    webgl2Supported = gl !== null;
    // Release the probe context right away; Chromium caps live WebGL contexts.
    gl?.getExtension("WEBGL_lose_context")?.loseContext();
  }
  return webgl2Supported;
}

/** Test hook: forget the cached probe result. */
export function resetWebgl2Probe(): void {
  webgl2Supported = undefined;
}

/**
 * Switch a terminal to xterm's WebGL renderer. Call after `terminal.open()`.
 *
 * If the GPU context is lost for good (driver reset, or Chromium reclaiming the
 * oldest context when too many are open), the addon is disposed and xterm falls
 * back to its DOM renderer, so the terminal stays usable.
 */
export function loadGpuRenderer(
  terminal: { loadAddon: (addon: ITerminalAddon) => void },
  createAddon: () => GpuRendererAddon,
): void {
  let addon: GpuRendererAddon | undefined;
  try {
    addon = createAddon();
    const loaded = addon;
    loaded.onContextLoss(() => loaded.dispose());
    terminal.loadAddon(loaded);
  } catch (err) {
    // xterm registers an addon before activating it; disposing unregisters it.
    addon?.dispose();
    console.warn("Terminal: GPU renderer unavailable, using the DOM renderer", err);
  }
}
