// Mode 2031 (color-scheme change reports, contour-terminal "dark and light mode
// detection"). A program turns it on with CSI ? 2031 h and off with CSI ? 2031 l;
// while it is on, the terminal sends CSI ? 997 ; 1 n (dark) or 2 n (light) when its
// theme changes between the two. Claude Code's Auto theme uses this to repaint live.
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

/** The report's value: 1 dark, 2 light. */
export type ColorScheme = 1 | 2;

function channels(color: string): number[] | null {
  const c = color.trim();
  const hex = /^#([0-9a-f]{3,8})$/i.exec(c)?.[1];
  if (hex) {
    const wide = hex.length < 6 ? [...hex.slice(0, 3)].map((d) => d + d) : [0, 2, 4].map((i) => hex.slice(i, i + 2));
    return wide.map((d) => parseInt(d, 16));
  }
  const rgb = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(c);
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null;
}

/**
 * Light or dark for the terminal's own background, which a fixed theme, a custom
 * background or a tab tint can set apart from Obsidian's mode. `fallbackDark`
 * covers a colour this can't read.
 */
export function colorSchemeOf(background: string | undefined, fallbackDark: boolean): ColorScheme {
  const rgb = background ? channels(background) : null;
  if (!rgb || rgb.some(Number.isNaN)) return fallbackDark ? 1 : 2;
  const [r, g, b] = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  // WCAG relative luminance; 0.179 is where white and black text contrast equally.
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.179 ? 1 : 2;
}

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
