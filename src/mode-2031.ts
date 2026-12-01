// Mode 2031 (color-scheme change reports, contour-terminal "dark and light mode
// detection"). A program turns it on with CSI ? 2031 h and off with CSI ? 2031 l;
// while it is on, updateTheme() sends CSI ? 997 ; 1 n (dark) or 2 n (light) on
// each Obsidian theme switch. Claude Code's Auto theme uses this to repaint live.
//
// A program that is killed never sends the "off" code, so the flag would stay on
// and the next switch would type ESC[?997;Nn into the shell. The shell's next
// prompt (OSC 133 A) and a terminal reset (RIS, DECSTR) therefore clear it.

interface Mode2031Parser {
  registerCsiHandler(
    id: { prefix?: string; intermediates?: string; final: string },
    callback: (params: (number | number[])[]) => boolean | Promise<boolean>
  ): { dispose(): void };
  registerEscHandler(
    id: { intermediates?: string; final: string },
    handler: () => boolean | Promise<boolean>
  ): { dispose(): void };
  registerOscHandler(
    ident: number,
    callback: (data: string) => boolean | Promise<boolean>
  ): { dispose(): void };
}

export const MODE_2031 = 2031;

/**
 * Track mode 2031 for one terminal. Every handler returns false so xterm's own
 * handling (other DECSET/DECRST params, the reset itself, other OSC 133
 * handlers) still runs. Nothing may throw: a throw stops the tab's parser.
 */
export function registerMode2031(
  parser: Mode2031Parser,
  set: (on: boolean) => void
): { dispose(): void } {
  const safe = (on: boolean): void => {
    try {
      set(on);
    } catch {
      // Ignore: a failing callback must never reach the parser.
    }
  };
  const disposables = [
    parser.registerCsiHandler({ prefix: "?", final: "h" }, (params) => {
      if (params.includes(MODE_2031)) safe(true);
      return false;
    }),
    parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
      if (params.includes(MODE_2031)) safe(false);
      return false;
    }),
    parser.registerOscHandler(133, (data) => {
      if (data.startsWith("A")) safe(false);
      return false;
    }),
    parser.registerEscHandler({ final: "c" }, () => {
      safe(false);
      return false;
    }),
    parser.registerCsiHandler({ intermediates: "!", final: "p" }, () => {
      safe(false);
      return false;
    }),
  ];
  return {
    dispose(): void {
      for (const d of disposables) d.dispose();
    },
  };
}
