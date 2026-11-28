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

export interface TabNameInput {
  name: string;
  title?: string;
  userNamed: boolean;
  cwd: string;
}

/** Name shown on a tab. Precedence: user name, title, folder, base name. */
export function displayName(s: TabNameInput, useTitles: boolean): string {
  if (s.userNamed || !useTitles) return s.name;
  if (s.title) return s.title;
  const folder = folderLabel(s.cwd);
  return folder || s.name;
}
