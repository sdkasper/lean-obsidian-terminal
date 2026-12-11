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

/** The auto-generated name for tab number `n`. */
export function defaultTabName(n: number | string): string {
  return `Terminal ${n}`;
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
 * Folder from an OSC 7 report ("file://host/path"): the path, percent-decoded
 * (raw text if the decoding fails). "file:///C:/x" gives "C:/x". Anything that
 * isn't a file URL gives undefined.
 */
export function parseOsc7(data: string): string | undefined {
  const m = /^file:\/\/([^/]*)(\/.*)$/i.exec(data);
  if (!m) return undefined;
  let path = m[2];
  try {
    path = decodeURIComponent(path);
  } catch {
    // bad % sequence: keep the raw text
  }
  return path.replace(/^\/(?=[A-Za-z]:(?:\/|$))/, "");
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

/** True when the title starts with a status glyph: a program such as Claude Code is running. */
export function hasStatusGlyph(title: string | undefined): boolean {
  return leadingGlyph(title ?? "") !== "";
}

const STATUS_GLYPH = /^\s*([\u2800-\u28FF\u2722\u2733\u2736\u273B\u273D\u00B7\u25D0-\u25D3])/u;

const LEADING_SYMBOLS = /^(?:[^\p{L}\p{N} -~]|\s)+/u;

export interface TabNameInput {
  name: string;
  title?: string;
  /** Name the user gave while a program with a status glyph was running. */
  sessionName?: string;
  userNamed: boolean;
  /** Folder the tab was opened in. */
  cwd: string;
  /** Folder the shell last reported (OSC 7); beats `cwd` for the folder label. */
  liveCwd?: string;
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
  const folder = folderLabel(s.liveCwd ?? s.cwd);
  if (s.title) {
    // "Topic · Folder": say which project the session is in. Skip it when the
    // title already is the folder name (a plain shell prompt).
    return folder && s.title !== folder ? `${s.title} · ${folder}` : s.title;
  }
  return folder || s.name;
}

/**
 * What the rename box starts with, and whether the rename names a running
 * session (status glyph showing) rather than the tab. The box never holds the
 * status glyph or the " · Folder" suffix.
 */
export function renameBoxText(s: TabNameInput, useTitles: boolean): { text: string; inSession: boolean } {
  const inSession = useTitles && hasStatusGlyph(s.title);
  const bareTitle = stripLeadingSymbols(s.title ?? "") || folderLabel(s.liveCwd ?? s.cwd) || s.name;
  if (inSession) return { text: s.sessionName ?? bareTitle, inSession };
  if (s.userNamed) return { text: s.name, inSession };
  return { text: useTitles && s.title ? bareTitle : displayName(s, useTitles), inSession };
}

/** Shells whose executable path or bare name is a default window title, not a topic. */
const SHELL_NAMES = new Set(["powershell", "pwsh", "cmd", "bash", "zsh", "fish", "sh", "dash", "nu"]);

function programName(path: string): string {
  return (path.split(/[\\/]/).pop() ?? "").toLowerCase().replace(/\.exe$/, "");
}

/**
 * True when the title is only the shell naming itself: its executable path (what
 * ConPTY sends at startup; cmd appends " - <command>") or its bare name. A title
 * with a status glyph is always a program's own.
 */
function isShellTitle(title: string, shellPath: string): boolean {
  if (hasStatusGlyph(title)) return false;
  const own = programName(shellPath);
  const text = title.replace(/^Administrator: /, "");
  if (!/^(?:[A-Za-z]:[\\/]|[\\/])/.test(text)) return own !== "" && text.toLowerCase().replace(/\.exe$/, "") === own;
  const path = /^(.*?\.exe)(?: - .*)?$/i.exec(text)?.[1] ?? text;
  const name = programName(path);
  return name === own || SHELL_NAMES.has(name);
}

/** The tab title for a raw OSC 0/2 string, or undefined when it names only the shell. */
export function titleFrom(raw: string, shellPath: string): string | undefined {
  const title = sanitizeTitle(raw);
  return isShellTitle(title, shellPath) ? undefined : title;
}

/**
 * The shell is back at its prompt (OSC 133), so a title that still has a status
 * glyph belongs to a program that has exited: drop it and the session name.
 * Only the shell scripts' own marks count ("A" and "D;<exit>"): Claude Code marks
 * its turns with "A;redraw=0" and a bare "D" while it is still running.
 * Returns true when something was dropped.
 */
export function clearExitedTitle(s: { title?: string; sessionName?: string }, mark: string): boolean {
  if (mark !== "A" && !mark.startsWith("D;")) return false;
  if (!hasStatusGlyph(s.title)) return false;
  s.title = undefined;
  s.sessionName = undefined;
  return true;
}
