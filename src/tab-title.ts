/**
 * Pure helpers for naming tabs from the terminal title (OSC 0/2) or the
 * folder a tab was opened in.
 */

/** Strip control characters, collapse whitespace, trim. Keeps emoji and glyphs. */
export function sanitizeTitle(raw: string): string {
  return raw
    // eslint-disable-next-line no-control-regex -- control characters are exactly what this strips
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** True for the auto-generated "Terminal N" name. */
export function isDefaultName(name: string): boolean {
  return /^Terminal \d+$/.test(name);
}

/** Last path segment of a folder path; "" for the root or an empty path. */
export function folderLabel(cwd: string): string {
  const parts = cwd.split(/[\\/]+/).filter((p) => p.length > 0);
  const last = parts[parts.length - 1] ?? "";
  if (last === "~") return "";
  // Bare Windows drive ("C:") is not a folder name
  if (/^[A-Za-z]:$/.test(last)) return "";
  return last;
}

/**
 * Drop a leading status glyph such as Claude Code's animated spinner (plus
 * emoji joiners and spaces). Only non-ASCII symbols go: ASCII punctuation such
 * as "[WIP]", "#12" or "~/x" is kept. Returns "" if nothing is left.
 */
export function stripLeadingSymbols(text: string): string {
  return text.replace(LEADING_SYMBOLS, "");
}

/**
 * The leading status glyph of a title, or "". Only spinner-style glyphs count
 * (Braille frames and the star/dot glyphs Claude Code uses), so a prompt theme's
 * "➜" or emoji doesn't end up in front of a renamed tab.
 */
export function leadingGlyph(text: string): string {
  return text.match(STATUS_GLYPH)?.[1] ?? "";
}

const STATUS_GLYPH = /^\s*([\u2800-\u28FF\u2722\u2733\u2736\u273B\u273D\u00B7])/u;

const LEADING_SYMBOLS = /^(?:[^\p{L}\p{N} -~]|\s)+/u;

export interface TabNameInput {
  name: string;
  title?: string;
  /** Name the user gave while a program with a status glyph was running. */
  sessionName?: string;
  userNamed: boolean;
  cwd: string;
}

/**
 * Name shown on a tab. While a program with a status glyph (e.g. Claude Code)
 * runs: its session name if the user gave one, else its title (plus folder).
 * Otherwise: the tab's own user name, else the title (plus folder), the folder,
 * or the base name.
 */
export function displayName(s: TabNameInput, useTitles: boolean): string {
  if (!useTitles) return s.name;
  const glyph = s.title ? leadingGlyph(s.title) : "";
  if (glyph) {
    if (s.sessionName) return `${glyph} ${stripLeadingSymbols(s.sessionName) || s.sessionName}`;
  } else if (s.userNamed) {
    return s.name;
  }
  const folder = folderLabel(s.cwd);
  if (s.title) {
    // "Topic · Folder": say which project the session is in. Skip it when the
    // title already is the folder name (a plain shell prompt).
    return folder && s.title !== folder ? `${s.title} · ${folder}` : s.title;
  }
  return folder || s.name;
}
