import { Notice, App, FileSystemAdapter, TFile } from "obsidian";
import type { AppWithDrag, ElectronWithWebUtils, ElectronWithClipboard, FileWithPath } from "./obsidian-internals";
import { Terminal, type ILink } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { SerializeAddon } from "@xterm/addon-serialize";
import { SearchAddon } from "@xterm/addon-search";
import { registerOsc52 } from "./osc52-clipboard";
import { restoreSeparator } from "./restore-separator";
import type { IDisposable } from "@xterm/xterm";
import { PtyManager } from "./pty-manager";
import { fitTerminalSession } from "./terminal-layout";
import {
  findPathCandidates, splitLineSuffix, isUncPath, canOpenDirectly, quotePath, sanitizePaste,
  shellHonorsBracketedPaste, stripEscapes, tabsToSpaces, hasControlChars,
} from "./path-links";
import { planTabCwd } from "./tab-cwd";
import {
  ResumeTracker, parseClaudeRecord, parsePsTable, findTabClaude, parseSessionFile,
  guardDecision, makeThrottle, ResumeClaims, resumeSupported, type GuardDecision, type ClaudeRecord, type GuardProbe,
} from "./claude-resume";
import { encodeProjectDir } from "./claude-sessions";
import { PasteConfirmModal } from "./paste-confirm-modal";
import { requireNode, nodeProcess } from "./node-api";
import { isObsidianDark } from "./themes";
import { mixHex } from "./color-utils";
import { findTabColor, DEFAULT_TINT_STRENGTH, MAX_TINT_STRENGTH } from "./tab-colors";
import { ThemeRegistry } from "./theme-registry";
import type { TerminalPluginSettings, NotificationSound } from "./settings";
import { resolveShellPath } from "./settings";
import type { BinaryManager } from "./binary-manager";
import {
  NO_RESUME, normalizeResumeCommand, resumeCommandFor, resumeFieldsOf, sessionIdFromResume,
  type ResumeFields, type SavedTab,
} from "./session-state";
import { WikiLinkAutocomplete, type AutocompleteEntry } from "./wikilink-autocomplete";
import type { KeyHandlerRegistry } from "./key-handler-registry";
import { normalizeContrastRatio } from "./contrast-ratio";

const SEARCH_DECORATIONS = {
  matchBackground: "#ffff0050",
  matchBorder: "#ffff0090",
  matchOverviewRuler: "#ffff0090",
  activeMatchBackground: "#ff660090",
  activeMatchBorder: "#ff660090",
  activeMatchColorOverviewRuler: "#ff660090",
} as const;

interface ParsedShortcut {
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  key: string;
}

function parseShortcut(s: string): ParsedShortcut | null {
  if (!s.trim()) return null;
  const parts = s.split("+");
  const key = parts[parts.length - 1];
  const lower = parts.map((p) => p.toLowerCase());
  return {
    ctrl: lower.includes("ctrl"),
    shift: lower.includes("shift"),
    alt: lower.includes("alt"),
    meta: lower.includes("meta") || lower.includes("cmd"),
    key,
  };
}

function matchesShortcut(e: KeyboardEvent, shortcut: string): boolean {
  const p = parseShortcut(shortcut);
  if (!p) return false;
  return (
    e.ctrlKey === p.ctrl &&
    e.shiftKey === p.shift &&
    e.altKey === p.alt &&
    e.metaKey === p.meta &&
    e.key.toLowerCase() === p.key.toLowerCase()
  );
}

export interface TerminalSession extends ResumeFields {
  id: string;
  name: string;
  terminal: Terminal;
  fitAddon: FitAddon;
  serializeAddon: SerializeAddon;
  pty: PtyManager;
  containerEl: HTMLElement;
  color: string;
  /** Working directory the shell was spawned in. */
  cwd: string;
  /** Decides when the three resume fields are cleared. */
  claude: ResumeTracker;
  /** Disposables for parser/event handlers — cleaned up on close. */
  parserDisposables: IDisposable[];
  /** Mode 2031 state for terminal color queries. */
  mode2031: boolean;
  /** Whether this tab is pinned and cannot be closed. */
  pinned: boolean;
  autocomplete: WikiLinkAutocomplete | null;
  /** Floating label shown while a file is dragged over the terminal. */
  dragLabel: HTMLElement;
  searchAddon: SearchAddon;
  overlayEl: HTMLElement;
  toggleSearch: () => void;
  /**
   * PTY output received while a restored buffer is still being parsed. Set only
   * during that replay; flushed (after the restore separator) once it is done.
   */
  heldOutput?: string[];
}

/** Options for restoring a tab from persisted state (via setState). */
export interface CreateTabOpts extends ResumeFields {
  name?: string;
  color?: string;
  cwd?: string;
  bufferSerial?: string;
  pinned?: boolean;
}

/** Play a notification sound via the Web Audio API. */
function playNotificationSound(sound: NotificationSound, volume: number): void {
  try {
    const ctx = new AudioContext();
    const vol = Math.max(0, Math.min(volume, 100)) / 100;

    switch (sound) {
      case "chime": {
        // Two-tone ascending: 660 Hz → 880 Hz
        const g = ctx.createGain();
        g.gain.value = vol;
        g.connect(ctx.destination);
        const o1 = ctx.createOscillator();
        o1.type = "sine";
        o1.frequency.value = 660;
        o1.connect(g);
        o1.start(ctx.currentTime);
        o1.stop(ctx.currentTime + 0.12);
        const o2 = ctx.createOscillator();
        o2.type = "sine";
        o2.frequency.value = 880;
        o2.connect(g);
        o2.start(ctx.currentTime + 0.12);
        o2.stop(ctx.currentTime + 0.24);
        g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.28);
        window.setTimeout(() => void ctx.close(), 350);
        break;
      }
      case "ping": {
        // Short high triangle wave
        const g = ctx.createGain();
        g.gain.value = vol;
        g.connect(ctx.destination);
        const o = ctx.createOscillator();
        o.type = "triangle";
        o.frequency.value = 1200;
        o.connect(g);
        o.start();
        g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.1);
        o.stop(ctx.currentTime + 0.1);
        window.setTimeout(() => void ctx.close(), 150);
        break;
      }
      case "pop": {
        // Short low sine
        const g = ctx.createGain();
        g.gain.value = vol;
        g.connect(ctx.destination);
        const o = ctx.createOscillator();
        o.type = "sine";
        o.frequency.value = 400;
        o.connect(g);
        o.start();
        g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.08);
        o.stop(ctx.currentTime + 0.08);
        window.setTimeout(() => void ctx.close(), 130);
        break;
      }
      default: {
        // "beep" — original 880 Hz sine
        const g = ctx.createGain();
        g.gain.value = vol;
        g.connect(ctx.destination);
        const o = ctx.createOscillator();
        o.type = "sine";
        o.frequency.value = 880;
        o.connect(g);
        o.start();
        g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.15);
        o.stop(ctx.currentTime + 0.15);
        window.setTimeout(() => void ctx.close(), 200);
        break;
      }
    }
  } catch {
    // Audio not available — silently ignore
  }
}

const ESC = "\x1b";

function resolveTerminalTheme(settings: TerminalPluginSettings, registry: ThemeRegistry) {
  const themeName = settings.theme === "auto"
    ? (isObsidianDark() ? "obsidian-dark" : "obsidian-light")
    : settings.theme;
  const theme = registry.get(themeName);
  if (settings.backgroundColor) {
    theme.background = settings.backgroundColor;
  }
  return theme;
}

/** Percent (0..MAX_TINT_STRENGTH) used to mix `color` into the terminal background. */
function tintRatioForColor(color: string, settings: TerminalPluginSettings): number {
  if (!color || !settings.tabColorTintsBackground) return 0;
  const def = findTabColor(settings.tabColors, color);
  const strength = Math.min(MAX_TINT_STRENGTH, Math.max(0, def?.tintStrength ?? DEFAULT_TINT_STRENGTH));
  return strength / 100;
}

/** Theme with the per-session tab color mixed into the background.
 *  resolveTerminalTheme already returns a fresh object (ThemeRegistry.get
 *  clones), so we mutate its background in place rather than spreading again. */
function resolveSessionTheme(
  session: Pick<TerminalSession, "color">,
  settings: TerminalPluginSettings,
  registry: ThemeRegistry,
) {
  const theme = resolveTerminalTheme(settings, registry);
  const ratio = tintRatioForColor(session.color, settings);
  if (ratio > 0 && theme.background) {
    theme.background = mixHex(theme.background, session.color, ratio);
  }
  return theme;
}

/** Raster image extensions that TUIs such as Claude Code attach as vision input. */
const IMAGE_PATH_PATTERN = /\.(png|jpe?g|gif|webp|bmp)$/i;

function isImagePath(path: string): boolean {
  return IMAGE_PATH_PATTERN.test(path);
}

/**
 * Wrap text in bracketed-paste markers (ESC[200~ … ESC[201~). A raw `pty.write`
 * arrives as individually typed characters; CLI apps like Claude Code only treat
 * an incoming file path as a pasted image attachment when it is delivered as a
 * single bracketed paste, matching what a real terminal paste sends.
 */
function bracketedPaste(text: string): string {
  // Escape bytes are removed so the text cannot close the paste early.
  return `\x1b[200~${stripEscapes(text)}\x1b[201~`;
}

/** Monotonic counter so rapid pastes in the same millisecond get unique names. */
let pasteImageCounter = 0;

/**
 * If the OS clipboard holds an image, persist it to a temp PNG and write the
 * path to the PTY as a bracketed paste so the running app attaches it.
 * Returns true when an image was handled, false to fall through to text paste.
 *
 * The temp file is deleted after a short delay: the receiving app reads the
 * image as soon as the path is pasted, so it is no longer needed afterwards.
 */
function pasteClipboardImage(pty: PtyManager): boolean {
  try {
    const { clipboard } = window.require("electron") as ElectronWithClipboard;
    const image = clipboard.readImage();
    if (!image || image.isEmpty()) return false;
    const os = window.require("os") as { tmpdir(): string };
    const fs = window.require("fs") as {
      writeFileSync(p: string, d: Uint8Array, opts?: { mode?: number }): void;
      unlinkSync(p: string): void;
    };
    const path = window.require("path") as { join(...p: string[]): string };
    const name = `lean-terminal-paste-${Date.now()}-${pasteImageCounter++}.png`;
    const file = path.join(os.tmpdir(), name);
    fs.writeFileSync(file, image.toPNG(), { mode: 0o600 });
    pty.write(bracketedPaste(file));
    window.setTimeout(() => {
      try { fs.unlinkSync(file); } catch (e) {
        console.warn("[lean-terminal] temp file cleanup failed:", e);
      }
    }, 30000);
    return true;
  } catch (err) {
    console.warn("[lean-terminal] Image paste failed:", err);
    return false;
  }
}

function extractDropPath(e: DragEvent, app: App): string | null {
  // OS file drag via text/uri-list (file:// URLs in Electron)
  const uriList = e.dataTransfer?.getData("text/uri-list");
  if (uriList) {
    const uri = uriList.split("\n")[0].trim();
    if (uri.startsWith("file://")) {
      return (window.require("url") as { fileURLToPath: (u: string) => string }).fileURLToPath(uri);
    }
  }

  // OS file drag via dataTransfer.files — webUtils.getPathForFile (Electron 32+) with .path fallback
  if (e.dataTransfer?.files.length) {
    const file = e.dataTransfer.files[0];
    try {
      const { webUtils } = window.require("electron") as ElectronWithWebUtils;
      const p = webUtils.getPathForFile(file);
      if (p) return p;
    } catch {
      const p = (file as FileWithPath).path;
      if (p) return p;
    }
  }

  // Obsidian internal file drag
  const draggable = (app as AppWithDrag).dragManager?.draggable;
  if (draggable?.file) {
    const adapter = app.vault.adapter as FileSystemAdapter;
    const pathMod = window.require("path") as { join: (...p: string[]) => string; sep: string };
    const vaultPath = draggable.file.path.split("/").join(pathMod.sep);
    return pathMod.join(adapter.getBasePath(), vaultPath);
  }

  return null;
}


/** A resolved path either opens inside the vault or in the system default app. */
type PathTarget =
  | { kind: "vault"; linkpath: string }
  | { kind: "external"; absPath: string };

/** Cache stat results so hovering/redrawing lines does not re-hit the disk. */
const fileExistsCache = new Map<string, boolean>();

/** One claim list for every terminal view, so two tabs never resume the same Claude session. */
const sharedResumeClaims = new ResumeClaims<TerminalSession>();

/** True if the absolute path exists and is a regular file (cached). */
function isExistingFile(absPath: string): boolean {
  const cached = fileExistsCache.get(absPath);
  if (cached !== undefined) return cached;
  let result = false;
  try {
    const fs = window.require("fs") as { statSync(p: string): { isFile(): boolean } };
    result = fs.statSync(absPath).isFile();
  } catch {
    result = false;
  }
  if (fileExistsCache.size > 1000) fileExistsCache.clear();
  fileExistsCache.set(absPath, result);
  return result;
}

/**
 * Resolve a path candidate to an open target, or null if it is not a real file.
 * Vault files (relative, bare name, or absolute-inside-vault) open in Obsidian;
 * absolute paths outside the vault open in the system default application.
 */
function resolvePathTarget(candidate: string, app: App): PathTarget | null {
  // Normalise backslashes so Windows paths resolve like POSIX ones.
  const norm = candidate.split("\\").join("/");
  // Never stat a network path from a hover: it triggers SMB/NTLM and can stall the UI.
  if (isUncPath(norm)) return null;
  let abs: string | null = null;
  if (norm.startsWith("/") || /^[A-Za-z]:\//.test(norm)) {
    abs = norm; // POSIX or Windows drive-absolute (e.g. C:/Users/...)
  } else if (norm.startsWith("~/")) {
    const os = window.require("os") as { homedir(): string };
    abs = os.homedir().split("\\").join("/") + norm.slice(1);
  }

  if (abs !== null) {
    const adapter = app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) {
      const base = adapter.getBasePath().split("\\").join("/");
      if (abs.startsWith(base + "/")) {
        const rel = abs.slice(base.length + 1);
        return app.vault.getAbstractFileByPath(rel) instanceof TFile
          ? { kind: "vault", linkpath: rel }
          : null;
      }
    }
    return isExistingFile(abs) ? { kind: "external", absPath: abs } : null;
  }

  const file = app.vault.getAbstractFileByPath(norm);
  if (file instanceof TFile) return { kind: "vault", linkpath: norm };
  // Bare names (e.g. CLAUDE.md) resolve the way Obsidian wiki-links do.
  const dest = app.metadataCache.getFirstLinkpathDest(norm, "");
  return dest ? { kind: "vault", linkpath: dest.path } : null;
}

export interface TabManagerOptions {
  app: App;
  tabBarEl: HTMLElement;
  terminalHostEl: HTMLElement;
  settings: TerminalPluginSettings;
  cwd: string;
  pluginDir: string;
  binaryManager: BinaryManager;
  themeRegistry: ThemeRegistry;
  /** Plugin-level registry of downstream key handlers, shared across all views/tabs. */
  keyHandlers: KeyHandlerRegistry;
  onActiveChange?: () => void;
  onTabsEmpty?: () => void;
  requestSaveLayout?: () => void;
  onSessionClose?: (tab: SavedTab) => void;
  /** Which tab runs each Claude session's resume; defaults to one list shared by every view. Tests pass their own. */
  resumeClaims?: ResumeClaims<TerminalSession>;
}

export class TerminalTabManager {
  private sessions: TerminalSession[] = [];
  private activeId: string | null = null;
  private tabBarEl: HTMLElement;
  private terminalHostEl: HTMLElement;
  private settings: TerminalPluginSettings;
  private cwd: string;
  private pluginDir: string;
  private binaryManager: BinaryManager;
  private themeRegistry: ThemeRegistry;
  private keyHandlers: KeyHandlerRegistry;
  private onActiveChange?: () => void;
  private onTabsEmpty?: () => void;
  private requestSaveLayout?: () => void;
  /** True while a clipboard paste is being fed to the terminal (bypasses autocomplete). */
  private pasting = false;
  private onSessionClose?: (tab: SavedTab) => void;
  private readonly resumeClaims: ResumeClaims<TerminalSession>;
  /** Set true by any terminal write/resize; consumed by the view's periodic save timer. */
  private outputDirty = false;
  private sessionCounter = 0;
  private dragSrcId: string | null = null;
  private readonly app: App;
  /** Claude session discovery: one `ps` per tick shared by all tabs of this manager. */
  private claudePollTimer: number | null = null;
  private claudePollBusy = false;
  private readonly claudePollThrottle = makeThrottle(2000, () => Date.now());

  constructor(opts: TabManagerOptions) {
    this.app = opts.app;
    this.tabBarEl = opts.tabBarEl;
    this.terminalHostEl = opts.terminalHostEl;
    this.settings = opts.settings;
    this.cwd = opts.cwd;
    this.pluginDir = opts.pluginDir;
    this.binaryManager = opts.binaryManager;
    this.themeRegistry = opts.themeRegistry;
    this.keyHandlers = opts.keyHandlers;
    this.onActiveChange = opts.onActiveChange;
    this.onTabsEmpty = opts.onTabsEmpty;
    this.requestSaveLayout = opts.requestSaveLayout;
    this.onSessionClose = opts.onSessionClose;
    this.resumeClaims = opts.resumeClaims ?? sharedResumeClaims;
  }

  /** Capture a session's current state as a SavedTab (used on close for recents). */
  private captureSession(session: TerminalSession): SavedTab {
    return {
      name: session.name,
      color: session.color,
      cwd: session.cwd,
      bufferSerial: this.settings.persistBuffer ? session.serializeAddon.serialize() : undefined,
      ...(session.resumeCommand ? resumeFieldsOf(session) : NO_RESUME),
      pinned: session.pinned || undefined,
    };
  }

  /**
   * Consume the dirty flag: returns true if output/resize happened since last call,
   * resetting it. Used by the view's periodic save timer.
   */
  consumeOutputDirty(): boolean {
    const was = this.outputDirty;
    this.outputDirty = false;
    return was;
  }

  /** Resume-on-restore is on and supported (macOS/Linux: it reads ~/.claude and runs `ps`). */
  private resumeFeatureOn(): boolean {
    return resumeSupported(this.settings, nodeProcess.platform);
  }

  /** Drop the stored resume fields (the session ended, failed to resume, or runs elsewhere). */
  private clearResume(session: TerminalSession): void {
    this.resumeClaims.release(session);
    if (!session.resumeCommand && session.resumeCwd === undefined && session.resumePid === undefined) return;
    Object.assign(session, NO_RESUME);
    this.requestSaveLayout?.();
  }

  private claudeHome(): string {
    return requireNode("path").join(requireNode("os").homedir(), ".claude");
  }

  private readSessionFiles(): { pid: number; sessionId: string; procStart: string }[] | null {
    const fs = requireNode("fs");
    const path = requireNode("path");
    const dir = path.join(this.claudeHome(), "sessions");
    let names: string[];
    try { names = fs.readdirSync(dir); } catch { return null; }
    const out: { pid: number; sessionId: string; procStart: string }[] = [];
    for (const name of names) {
      if (!/^\d+\.json$/.test(name)) continue;
      try {
        const f = parseSessionFile(fs.readFileSync(path.join(dir, name), "utf-8"));
        if (f) out.push(f);
      } catch { /* unreadable file: skip */ }
    }
    return out;
  }

  private guardProbe(): GuardProbe {
    return {
      alive: (pid) => {
        try {
          return nodeProcess.kill(pid, 0);
        } catch (err) {
          return !!err && typeof err === "object" && "code" in err && err.code === "EPERM";
        }
      },
      lstart: (pid) => {
        try {
          const out = requireNode("child_process").execFileSync(
            "ps", ["-o", "lstart=", "-p", String(pid)],
            { encoding: "utf8", timeout: 2000, windowsHide: true, env: { ...nodeProcess.env, TZ: "UTC", LC_ALL: "C" } }
          ).trim();
          return out || null;
        } catch {
          return null;
        }
      },
    };
  }

  /** False when another live tab of this plugin is already resuming the same session. */
  private claimResume(session: TerminalSession): boolean {
    const command = session.resumeCommand;
    if (!command) return false;
    const id = sessionIdFromResume(command);
    return this.resumeClaims.claim(id, session, (o) => o.resumeCommand === command && !o.claude.isTornDown);
  }

  /** Running-session guard for the tab's stored `claude --resume <id>`. */
  private evaluateGuard(session: TerminalSession): GuardDecision {
    const command = session.resumeCommand;
    if (!command) return "skip";
    try {
      const files = this.readSessionFiles();
      if (!files) return "go"; // no sessions folder: nothing to guard against
      const id = sessionIdFromResume(command);
      return guardDecision(id, session.resumePid, files, this.guardProbe());
    } catch {
      return "go";
    }
  }

  /**
   * Install an OSC 133 handler + fallback timer that writes `resumeCommand` to the
   * PTY once the shell is ready (signalled by OSC 133 A). Called from createTab
   * before pty.spawn so the handler catches the very first prompt.
   *
   * With resume-on-restore on, the command is kept after it runs (a second restart
   * must still resume), and it first passes the running-session guard. Off: today's
   * behaviour, the command is consumed.
   */
  private setupAutoResume(session: TerminalSession, terminal: Terminal): void {
    const feature = this.resumeFeatureOn();
    // idle: not written yet; waiting: holding for the tab's own exiting Claude; done: written or skipped.
    let phase: "idle" | "waiting" | "done" = "idle";
    let fallbackTimer: number | null = null;
    let backstopTimer: number | null = null;
    let waitTimer: number | null = null;
    let oscDisposable: { dispose: () => void } | null = null;

    const clearTimer = (t: number | null): null => {
      if (t) window.clearTimeout(t);
      return null;
    };
    const cleanup = (): void => {
      fallbackTimer = clearTimer(fallbackTimer);
      if (oscDisposable) { oscDisposable.dispose(); oscDisposable = null; }
    };
    const dispose = (): void => {
      cleanup();
      waitTimer = clearTimer(waitTimer);
      backstopTimer = clearTimer(backstopTimer);
    };

    let retries = 0;
    const rearm = (): void => {
      // Out of retries: stop polling but keep the OSC handler for a shell that starts late.
      if (retries++ >= 10) { fallbackTimer = null; return; }
      if (fallbackTimer) window.clearTimeout(fallbackTimer);
      fallbackTimer = window.setTimeout(runCommand, 1000);
    };

    const skip = (): void => {
      phase = "done";
      cleanup();
      this.resumeClaims.release(session);
      // The stored fields stay: when the other copy ends, the next restart resumes.
      new Notice("Claude session still running elsewhere: not resumed.");
    };

    const write = (): void => {
      phase = "done";
      cleanup();
      const command = session.resumeCommand;
      if (!command) return;
      if (!feature) session.resumeCommand = undefined;
      session.pty.write(command + "\r");
      if (feature) {
        session.claude.onWrite();
        // Shells without OSC 133 B (macOS /bin/bash 3.2, cmd) never report the command
        // ending: after 30 s, a resume that left no trace is dropped.
        backstopTimer = window.setTimeout(() => {
          backstopTimer = null;
          if (session.claude.onBackstop()) this.clearResume(session);
        }, 30000);
      }
      this.requestSaveLayout?.();
    };

    // The tab's own Claude may still be exiting after its PTY was killed (plugin
    // disable): poll without blocking, hold the write so nothing else can fire it.
    const startWait = (): void => {
      phase = "waiting";
      cleanup();
      const started = Date.now();
      const tick = (): void => {
        waitTimer = null;
        if (!session.resumeCommand) { phase = "idle"; return; }
        const d = this.evaluateGuard(session);
        if (d === "go") { write(); return; }
        if (d === "skip" || Date.now() - started >= 10000) { skip(); return; }
        waitTimer = window.setTimeout(tick, 250);
      };
      waitTimer = window.setTimeout(tick, 250);
    };

    const runCommand = (): void => {
      if (phase !== "idle" || !session.resumeCommand) return;
      // No shell yet (spawn is deferred, or binaries missing / spawn failed): keep the
      // saved command and look again shortly, so a late shell still gets it.
      if (!session.pty.isRunning) { rearm(); return; }
      if (feature) {
        if (!this.claimResume(session)) { skip(); return; }
        const d = this.evaluateGuard(session);
        if (d === "skip") { skip(); return; }
        if (d === "wait") { startWait(); return; }
      }
      write();
    };

    // Primary trigger: shell emits OSC 133 A ("prompt start") when ready for input
    oscDisposable = terminal.parser.registerOscHandler(133, (data) => {
      if (data.startsWith("A")) runCommand();
      return false; // allow other handlers to run
    });

    // Fallback for shells without OSC 133 support (e.g. cmd.exe): run after 2s
    fallbackTimer = window.setTimeout(runCommand, 2000);

    // Ensure the timers and OSC handler are cancelled if the tab closes before
    // the command fires (prevents writes to a dead PTY and handler leaks).
    session.parserDisposables.push({ dispose });
  }

  // --- Claude session discovery (resume-on-restore) ------------------------

  private startClaudePoller(): void {
    if (this.claudePollTimer !== null) return;
    this.claudePollTimer = window.setInterval(() => void this.pollClaude(), 5000);
  }

  private stopClaudePoller(): void {
    if (this.claudePollTimer !== null) window.clearInterval(this.claudePollTimer);
    this.claudePollTimer = null;
  }

  private readPsTable(): Promise<Map<number, number[]> | null> {
    return new Promise((resolve) => {
      try {
        requireNode("child_process").execFile(
          "ps", ["-axo", "pid=,ppid="],
          { encoding: "utf8", timeout: 3000, windowsHide: true },
          (err, stdout) => resolve(err ? null : parsePsTable(stdout))
        );
      } catch {
        resolve(null);
      }
    });
  }

  private readClaudeRecord(pid: number): ClaudeRecord | null {
    try {
      const path = requireNode("path");
      return parseClaudeRecord(
        requireNode("fs").readFileSync(path.join(this.claudeHome(), "sessions", `${pid}.json`), "utf-8")
      );
    } catch {
      return null;
    }
  }

  /** The record is usable only if its folder exists and its transcript is on disk. */
  private recordIsResumable(rec: ClaudeRecord): boolean {
    try {
      const fs = requireNode("fs");
      const path = requireNode("path");
      if (!fs.statSync(rec.cwd).isDirectory()) return false;
      return fs.statSync(
        path.join(this.claudeHome(), "projects", encodeProjectDir(rec.cwd), `${rec.sessionId}.jsonl`)
      ).isFile();
    } catch {
      return false;
    }
  }

  private async pollClaude(): Promise<void> {
    if (this.claudePollBusy) return;
    if (this.sessions.length === 0) { this.stopClaudePoller(); return; }
    if (!this.resumeFeatureOn()) { this.dropTrackedResumes(); return; }
    this.claudePollBusy = true;
    try {
      const table = await this.readPsTable();
      // The setting can be turned off while `ps` runs.
      if (!table || !this.resumeFeatureOn()) return;
      for (const session of [...this.sessions]) this.applyClaudeRecord(session, table);
    } finally {
      this.claudePollBusy = false;
    }
  }

  /**
   * The setting was turned off: forget what tracking collected, so no later save
   * keeps it. A one-off command (no stored folder) is left alone. The timer stays,
   * doing nothing, so turning the setting back on picks these tabs up again.
   */
  private dropTrackedResumes(): void {
    for (const session of this.sessions) {
      if (session.resumeCwd !== undefined) this.clearResume(session);
    }
  }

  private applyClaudeRecord(session: TerminalSession, table: Map<number, number[]>): void {
    const shellPid = session.pty.pid;
    if (shellPid === null) return;
    const rec = findTabClaude(shellPid, table, (pid) => this.readClaudeRecord(pid));
    if (!rec) {
      // An unreadable or half-written file is not "gone": the process must also be absent.
      const stillThere = session.resumePid !== undefined &&
        (session.resumePid === shellPid || (table.get(shellPid) ?? []).includes(session.resumePid));
      if (!stillThere && session.claude.onRecordGone()) this.clearResume(session);
      return;
    }
    if (!this.recordIsResumable(rec)) return;
    session.claude.onRecord();
    const command = resumeCommandFor(rec.sessionId);
    // The claimed session's live process is visible to the running-session guard from here on.
    if (session.resumeCommand === command) this.resumeClaims.release(session);
    if (session.resumeCommand !== command || session.resumeCwd !== rec.cwd || session.resumePid !== rec.pid) {
      Object.assign(session, { resumeCommand: command, resumeCwd: rec.cwd, resumePid: rec.pid });
      this.requestSaveLayout?.();
    }
  }

  /** Per-tab hooks for resume-on-restore: prompt/command markers and title-change polling. */
  private installClaudeTracking(session: TerminalSession, terminal: Terminal): void {
    const osc = terminal.parser.registerOscHandler(133, (data) => {
      if (!this.resumeFeatureOn()) return false;
      if (data.startsWith("A")) {
        if (session.claude.onPromptStart()) this.clearResume(session);
      } else if (data.startsWith("B")) {
        session.claude.onCommandStart();
      }
      return false;
    });
    session.parserDisposables.push(osc);
    // A title change usually means a program started or ended: look now, at most every 2 s.
    session.parserDisposables.push(
      terminal.onTitleChange(() => { if (this.claudePollThrottle()) void this.pollClaude(); })
    );
    this.startClaudePoller();
  }

  /**
   * Fire `command` once in `session` when the shell is ready (OSC 133 A), with
   * a 2s fallback for shells without OSC 133. Unlike setupAutoResume, the command
   * is held in a local closure and never written to `session.resumeCommand`, so it
   * cannot be accidentally serialized into saved workspace state.
   */
  private setupStartupCommand(session: TerminalSession, terminal: Terminal, command: string): void {
    let executed = false;
    let fallbackTimer: number | null = null;
    let oscDisposable: { dispose: () => void } | null = null;

    const cleanup = (): void => {
      if (fallbackTimer) { window.clearTimeout(fallbackTimer); fallbackTimer = null; }
      if (oscDisposable) { oscDisposable.dispose(); oscDisposable = null; }
    };

    let retries = 0;
    const rearm = (): void => {
      if (retries++ >= 10) { fallbackTimer = null; return; }
      if (fallbackTimer) window.clearTimeout(fallbackTimer);
      fallbackTimer = window.setTimeout(run, 1000);
    };

    const run = (): void => {
      if (executed) return;
      if (!session.pty.isRunning) { rearm(); return; }
      executed = true;
      cleanup();
      session.pty.write(command + "\r");
    };

    oscDisposable = terminal.parser.registerOscHandler(133, (data) => {
      if (data.startsWith("A")) run();
      return false;
    });

    fallbackTimer = window.setTimeout(run, 2000);

    // Ensure the timer and OSC handler are cancelled if the tab closes before
    // the command fires.
    session.parserDisposables.push({ dispose: cleanup });
  }

  private buildXterm(
    containerEl: HTMLElement,
    opts?: CreateTabOpts,
  ): { terminal: Terminal; fitAddon: FitAddon; serializeAddon: SerializeAddon; searchAddon: SearchAddon } {
    const terminal = new Terminal({
      fontSize: this.settings.fontSize,
      fontFamily: this.settings.fontFamily,
      lineHeight: this.settings.lineHeight,
      minimumContrastRatio: normalizeContrastRatio(this.settings.minimumContrastRatio),
      cursorBlink: this.settings.cursorBlink,
      cursorStyle: this.settings.cursorStyle,
      scrollback: this.settings.scrollback,
      theme: resolveSessionTheme(
        { color: opts?.color ?? "" },
        this.settings,
        this.themeRegistry,
      ),
      linkHandler: {
        activate: (_event: MouseEvent, uri: string) => {
          if (!/^(https?|obsidian):\/\//i.test(uri)) return;
          const { shell } = window.require("electron") as {
            shell: { openExternal: (url: string) => Promise<void> };
          };
          void shell.openExternal(uri);
        },
        allowNonHttpProtocols: true,
      },
    });

    const fitAddon = new FitAddon();
    const WEB_LINK_REGEX =
      /(https?|HTTPS?|obsidian):[/]{2}[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~[\]`()<>]/;
    const webLinksAddon = new WebLinksAddon((_event, uri) => {
      if (!/^(https?|obsidian):\/\//i.test(uri)) return;
      const { shell } = window.require("electron") as {
        shell: { openExternal: (url: string) => Promise<void> };
      };
      void shell.openExternal(uri);
    }, { urlRegex: WEB_LINK_REGEX });
    const serializeAddon = new SerializeAddon();
    const searchAddon = new SearchAddon();

    terminal.loadAddon(fitAddon);
    terminal.loadAddon(webLinksAddon);
    terminal.loadAddon(serializeAddon);
    terminal.loadAddon(searchAddon);
    terminal.open(containerEl);

    terminal.registerLinkProvider({
      provideLinks: (lineNumber: number, callback: (links: ILink[] | undefined) => void) => {
        const line = terminal.buffer.active.getLine(lineNumber - 1);
        if (!line) { callback([]); return; }
        const text = line.translateToString(true);
        const links: ILink[] = [];
        const re = /\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g;
        let match: RegExpExecArray | null;
        while ((match = re.exec(text)) !== null) {
          const name = match[1];
          const start = match.index + 1;
          const end = match.index + match[0].length + 1;
          links.push({
            range: {
              start: { x: start, y: lineNumber },
              end: { x: end, y: lineNumber },
            },
            text: match[0],
            decorations: { pointerCursor: true, underline: true },
            activate: (event: MouseEvent) => {
              // Cmd/Ctrl+click: open a fresh tab first, then resolve the link
              // into it via openLinkText (which handles wiki-link resolution).
              if (event.metaKey || event.ctrlKey) this.app.workspace.getLeaf("tab");
              void this.app.workspace.openLinkText(name, "", false);
            },
          });
        }
        callback(links);
      },
    });

    // Bare file paths open in Obsidian (vault files) or the system app (external).
    // Gated on settings.clickableFilePaths (live check, so toggling the setting
    // applies immediately to already-open tabs, not just newly created ones).
    terminal.registerLinkProvider({
      provideLinks: (lineNumber: number, callback: (links: ILink[] | undefined) => void) => {
        if (!this.settings.clickableFilePaths) { callback([]); return; }
        const line = terminal.buffer.active.getLine(lineNumber - 1);
        if (!line) { callback([]); return; }
        const text = line.translateToString(true);
        const links: ILink[] = [];
        for (const candidate of findPathCandidates(text)) {
          // Resolve the raw token first (so a file literally named "foo:42" still
          // wins); only if that fails, retry after peeling a trailing :line[:col]
          // suffix (e.g. "src/main.ts:42") and carry the line through so the file
          // opens at that position.
          let target = resolvePathTarget(candidate.value, this.app);
          let targetLine: number | null = null;
          if (!target) {
            const { path, line } = splitLineSuffix(candidate.value);
            if (path !== candidate.value) {
              const stripped = resolvePathTarget(path, this.app);
              if (stripped) {
                target = stripped;
                targetLine = line;
              }
            }
          }
          if (!target) continue;
          const resolved = target;
          links.push({
            range: {
              start: { x: candidate.start + 1, y: lineNumber },
              end: { x: candidate.end + 1, y: lineNumber },
            },
            text: candidate.value,
            decorations: { pointerCursor: true, underline: true },
            activate: (_event: MouseEvent) => {
              if (resolved.kind === "vault") {
                const dest = this.app.metadataCache.getFirstLinkpathDest(resolved.linkpath, "");
                if (dest instanceof TFile) {
                  const viewState =
                    targetLine != null ? { eState: { line: targetLine - 1 } } : undefined;
                  void this.app.workspace.getLeaf("tab").openFile(dest, viewState);
                } else {
                  void this.app.workspace.openLinkText(resolved.linkpath, "", true);
                }
              } else {
                const { shell } = window.require("electron") as {
                  shell: {
                    openPath: (p: string) => Promise<string>;
                    showItemInFolder: (p: string) => void;
                  };
                };
                // Only known document types are opened; everything else (programs,
                // scripts, shortcuts, unknown types) is revealed, not run, by a click.
                if (canOpenDirectly(resolved.absPath)) void shell.openPath(resolved.absPath);
                else shell.showItemInFolder(resolved.absPath);
              }
            },
          });
        }
        callback(links);
      },
    });

    return { terminal, fitAddon, serializeAddon, searchAddon };
  }

  private installDragDrop(containerEl: HTMLElement, pty: PtyManager): HTMLElement {
    const dragLabel = activeDocument.body.createDiv({ cls: "lean-terminal-drag-label" });
    dragLabel.setText("Paste path to file");

    const isFileDrag = (e: DragEvent): boolean =>
      !!e.dataTransfer?.types.includes("Files") ||
      !!(this.app as AppWithDrag).dragManager?.draggable;

    const showLabel = (e: DragEvent) => {
      dragLabel.addClass("lean-terminal-drag-label-visible");
      dragLabel.style.left = `${e.clientX + 14}px`;
      dragLabel.style.top = `${e.clientY + 14}px`;
    };
    const hideLabel = () => { dragLabel.removeClass("lean-terminal-drag-label-visible"); };

    containerEl.addEventListener("dragenter", (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      showLabel(e);
    });

    containerEl.addEventListener("dragover", (e) => {
      if (!isFileDrag(e)) return;
      e.preventDefault();
      e.dataTransfer!.dropEffect = "copy";
      showLabel(e);
    });

    containerEl.addEventListener("dragleave", (e) => {
      if (!containerEl.contains(e.relatedTarget as Node)) hideLabel();
    });

    containerEl.addEventListener("drop", (e) => {
      e.preventDefault();
      hideLabel();
      const path = extractDropPath(e, this.app);
      if (!path) return;
      // Both kinds are inserted quoted for the shell: a bare name such as `a$(calc).png`
      // would run as code on Enter. Images go in as a bracketed paste so a TUI such as
      // Claude Code attaches them; other files are typed in.
      const quoted = quotePath(path, pty.shellPath);
      if (quoted === null) new Notice("Could not safely quote this file name for the shell.");
      else pty.write(isImagePath(path) ? bracketedPaste(quoted) : quoted);
    });

    return dragLabel;
  }

  private buildSearchOverlay(
    containerEl: HTMLElement,
    terminal: Terminal,
    searchAddon: SearchAddon,
  ): { overlayEl: HTMLElement; toggleSearch: () => void; resultsDisposable: IDisposable } {
    const overlayEl = containerEl.createDiv({ cls: "lean-terminal-search-overlay" });
    const searchInput = overlayEl.createEl("input", { type: "text" });
    searchInput.addClass("lean-terminal-search-input");
    searchInput.placeholder = "Find...";
    const counterEl = overlayEl.createSpan({ cls: "lean-terminal-search-counter" });
    const prevBtn = overlayEl.createEl("button", { cls: "lean-terminal-search-btn", text: "↑" });
    const nextBtn = overlayEl.createEl("button", { cls: "lean-terminal-search-btn", text: "↓" });
    const caseBtn = overlayEl.createEl("button", { cls: "lean-terminal-search-btn", text: "Aa" });
    const closeSearchBtn = overlayEl.createEl("button", { cls: "lean-terminal-search-btn", text: "×" });

    let caseSensitive = false;

    const runSearch = (forward: boolean, incremental = false) => {
      const q = searchInput.value;
      const opts = { caseSensitive, incremental, decorations: SEARCH_DECORATIONS };
      if (forward) searchAddon.findNext(q, opts);
      else searchAddon.findPrevious(q, opts);
    };

    const resultsDisposable = searchAddon.onDidChangeResults((result: { resultIndex: number; resultCount: number } | undefined) => {
      if (!result || result.resultCount === 0) {
        counterEl.setText(searchInput.value ? "No results" : "");
      } else {
        counterEl.setText(`${result.resultIndex + 1} of ${result.resultCount}`);
      }
    });

    const showSearch = () => {
      overlayEl.addClass("lean-terminal-search-overlay--visible");
      if (searchInput.value) runSearch(true, true);
      searchInput.focus();
    };

    const hideSearch = () => {
      overlayEl.removeClass("lean-terminal-search-overlay--visible");
      searchAddon.clearDecorations();
      counterEl.setText("");
      terminal.focus();
    };

    const toggleSearch = () => {
      if (overlayEl.hasClass("lean-terminal-search-overlay--visible")) hideSearch();
      else showSearch();
    };

    searchInput.addEventListener("input", () => runSearch(true, true));
    searchInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if (e.shiftKey) runSearch(false);
        else runSearch(true);
      } else if (e.key === "Escape") {
        hideSearch();
      }
    });

    nextBtn.addEventListener("click", () => runSearch(true));
    prevBtn.addEventListener("click", () => runSearch(false));
    caseBtn.addEventListener("click", () => {
      caseSensitive = !caseSensitive;
      caseBtn.toggleClass("lean-terminal-search-btn--active", caseSensitive);
      if (searchInput.value) runSearch(true, true);
    });
    closeSearchBtn.addEventListener("click", () => hideSearch());

    return { overlayEl, toggleSearch, resultsDisposable };
  }

  /**
   * Paste text into a session the way a real terminal does. Escape bytes are
   * removed so the text cannot end its own bracketed paste, and a multi-line paste
   * into a shell without bracketed paste (cmd.exe) is confirmed first, because
   * there every line would run on arrival.
   */
  private pasteText(session: TerminalSession, text: string): void {
    const { text: cleaned, removed } = sanitizePaste(text);
    if (removed > 0) new Notice(`Removed ${removed} hidden character(s) from the paste.`);
    if (cleaned.length === 0) return;
    // The mode bit alone is not trusted: any program output can set it (ESC[?2004h), and
    // shells that do not read bracketed paste (cmd, dash, tcsh, PowerShell, ...) run
    // every line of a "bracketed" paste anyway. Only shells known to honor it skip the confirm.
    const inert =
      shellHonorsBracketedPaste(session.pty.shellPath, nodeProcess.platform) &&
      session.terminal.modes.bracketedPasteMode;
    // Outside an inert paste a tab is completion, not text, and the preview cannot show
    // what it would pick, so tabs become spaces before the preview and the paste.
    const clean = inert ? cleaned : tabsToSpaces(cleaned);
    const send = (): void => {
      // xterm emits the paste through onData synchronously; the flag keeps it away
      // from the wiki-link autocomplete, which would drop it or open on a `[[`.
      this.pasting = true;
      try { session.terminal.paste(clean); } finally { this.pasting = false; }
    };
    if (/[\r\n]/.test(clean) && !inert) {
      new PasteConfirmModal(this.app, clean, send).open();
    } else {
      send();
    }
  }

  private installKeyHandler(terminal: Terminal, id: string): void {
    // Browser paste events (Edit > Paste on macOS, middle-click on Linux) would reach
    // xterm's own handler untouched; take them over so they get the same treatment.
    terminal.element?.addEventListener("paste", (e: ClipboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const s = this.sessions.find((s) => s.id === id);
      const text = e.clipboardData?.getData("text/plain");
      if (s && text) this.pasteText(s, text);
    }, true);

    terminal.attachCustomKeyEventHandler((e: KeyboardEvent) => {
      const s = this.sessions.find((s) => s.id === id);

      // Downstream-registered handlers run first, in registration order. If any
      // returns false the event is consumed and the chain — including the built-in
      // autocomplete/search handling below — stops. See KeyHandlerRegistry.
      if (s && !this.keyHandlers.dispatch(e, s)) return false;

      // Wiki-link autocomplete swallows navigation keys while its dropdown is open.
      if (s?.autocomplete?.handleKey(e)) return false;

      if (e.type !== "keydown") return true;

      // Stop Escape from bubbling to Obsidian's document handlers (modal dismiss etc.)
      // xterm still sends \x1b to the PTY via its normal processing (return true)
      if (e.key === "Escape") {
        e.stopPropagation();
        return true;
      }

      const mod = e.metaKey || e.ctrlKey;

      // Search shortcut
      if (matchesShortcut(e, this.settings.searchShortcut)) {
        e.preventDefault();
        const s = this.sessions.find((s) => s.id === id);
        if (s) s.toggleSearch();
        return false;
      }

      // Readline shortcuts (Ctrl+K/U/W/E/L) — gate on settings toggle
      if (this.settings.readlineShortcuts && e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        const readlineCode: Record<string, string> = {
          k: "\x0b",  // kill to end of line
          u: "\x15",  // kill to start of line
          w: "\x17",  // kill previous word
          e: "\x05",  // move to end of line
          l: "\x0c",  // clear screen
        };
        const code = readlineCode[e.key.toLowerCase()];
        if (code) {
          e.preventDefault();
          const s = this.sessions.find((s) => s.id === id);
          if (s) s.pty.write(code);
          return false;
        }
      }

      // Shift+Enter: send newline without submitting
      if (e.shiftKey && e.key === "Enter") {
        e.preventDefault();
        const s = this.sessions.find((s) => s.id === id);
        if (s) s.pty.write("\n");
        return false;
      }

      // Paste: Ctrl+V / Cmd+V / Shift+Insert
      if ((mod && e.key === "v") || (e.shiftKey && e.key === "Insert")) {
        e.preventDefault();
        const s = this.sessions.find((s) => s.id === id);
        if (!s) return false;
        // Text wins when the clipboard holds both (Excel and Word also put a bitmap
        // there); an image-only clipboard is attached as a file. terminal.paste()
        // applies bracketed paste and line-ending rules like a real terminal.
        navigator.clipboard.readText().then((text) => {
          if (text) this.pasteText(s, text);
          else pasteClipboardImage(s.pty);
        }).catch(() => {
          pasteClipboardImage(s.pty);
        });
        return false;
      }

      // Copy: Ctrl+C / Cmd+C when there is a selection (otherwise send SIGINT)
      if (mod && e.key === "c" && terminal.hasSelection()) {
        navigator.clipboard.writeText(terminal.getSelection()).catch(() => {});
        terminal.clearSelection();
        return false;
      }

      return true;
    });
  }

  private buildAutocomplete(
    terminal: Terminal,
    pty: PtyManager,
    containerEl: HTMLElement,
  ): WikiLinkAutocomplete | null {
    if (!this.settings.wikiLinkAutocomplete) return null;

    // The two `[[` chars were already echoed (autocomplete observes data, never
    // consumes), so path modes prepend two DEL chars to erase them before
    // writing the resolved path.
    const ERASE_BRACKETS = "\x7f\x7f";
    const resolveInsertion = (entry: AutocompleteEntry | null, query: string): string => {
      const mode = this.settings.wikiLinkInsertMode;
      // entry.path holds the full vault-relative path with extension
      // (e.g. "Folder/Note.md" or "Drawings/Sketch.canvas"). Path-mode
      // insertion uses it directly so non-markdown notes work too.
      if (entry?.isFile && entry.path && (mode === "vault-path" || mode === "absolute-path")) {
        let target = entry.path;
        if (mode === "absolute-path") {
          const adapter = this.app.vault.adapter as FileSystemAdapter;
          const path = window.require("path") as { join: (...parts: string[]) => string; sep: string };
          target = path.join(adapter.getBasePath(), entry.path.split("/").join(path.sep));
        }
        const quoted = quotePath(target, pty.shellPath);
        if (quoted !== null) return `${ERASE_BRACKETS}${quoted}`;
        new Notice("Could not safely quote this file name for the shell; inserting the note name instead.");
      }
      // Wiki-link mode (default) and unresolved/empty fallbacks. A name holding a
      // control character (a note made outside Obsidian can contain a newline) would
      // submit the line, so it is never written to the shell.
      if (entry) return hasControlChars(entry.name) ? "]]" : `${entry.name}]]`;
      if (query.length > 0) return `${query}]]`;
      return "]]";
    };

    return new WikiLinkAutocomplete(
      this.app,
      terminal,
      (d: string) => pty.write(d),
      containerEl,
      resolveInsertion,
    );
  }

  /** Write to the terminal, or queue behind a restored buffer that is still replaying. */
  private writeOrHold(session: TerminalSession, data: string): void {
    if (session.heldOutput) session.heldOutput.push(data);
    else session.terminal.write(data);
  }

  private spawnPty(session: TerminalSession, terminal: Terminal, fitAddon: FitAddon, sessionCwd: string): void {
    const pty = session.pty;
    // Double-rAF: first frame renders the container, second guarantees layout is
    // complete so fitAddon reads correct dimensions. More reliable than a fixed
    // 100ms timeout, which is too short on slow startup and wasted on fast ones.
    window.requestAnimationFrame(() => { window.requestAnimationFrame(() => {
      // Abort if the session was destroyed while waiting (e.g. openTabOrView
      // destroy-and-recreate flow replaces a default tab during these two frames)
      if (!this.sessions.some((s) => s.id === session.id)) return;

      try {
        fitAddon.fit();
      } catch {
        // ignore
      }

      const cols = terminal.cols || 80;
      const rows = terminal.rows || 24;

      if (!this.binaryManager.isReady()) {
        this.writeOrHold(session, "\r\n\x1b[33mTerminal binaries not installed.\x1b[0m\r\n");
        this.writeOrHold(session, "Go to Settings → Terminal to download them.\r\n");
        return;
      }

      try {
        pty.spawn(resolveShellPath(this.settings), sessionCwd, cols, rows);
      } catch (err) {
        const message = err instanceof Error ? err.message : "unknown error";
        console.error("Terminal: failed to spawn shell", err);
        this.writeOrHold(session, `\r\nFailed to spawn shell: ${message}\r\n`);
        return;
      }

      // Wire data: PTY -> xterm
      pty.onData((data: string) => {
        // A restored buffer may still be parsing; keep new output behind the
        // separator that closes it off (see createTab).
        this.writeOrHold(session, data);
      });

      // Wire data: xterm -> PTY. Autocomplete may consume data (returns true) to
      // prevent keypress-echoed chars from reaching the PTY while active.
      terminal.onData((data: string) => {
        if (this.pasting || !session.autocomplete?.handleData(data)) pty.write(data);
      });

      pty.onExit((exitInfo) => {
        this.notifyCompletion(session, exitInfo.exitCode);
        this.forceCloseTab(session.id);
      });
    }); });
  }

  /**
   * The resume fields a restored tab keeps, and the folder to spawn its shell in.
   * Claude finds a session by the folder it was started in, so a usable resume
   * folder wins over the tab's own; an unusable one drops the resume.
   */
  private planResumeSpawn(
    opts: CreateTabOpts | undefined,
    spawnCwd: string,
    isDirectory: (p: string) => boolean
  ): { resume: ResumeFields; sessionCwd: string; resumeDirUsed: boolean; autoRun: boolean } {
    const feature = this.resumeFeatureOn();
    // Every way into a tab (saved layout, obsidian:// link, recents, picker) passes here, so the
    // command is normalised once: lower-case id, exact prefix, or dropped with a Notice.
    const raw = opts?.resumeCommand;
    const command = typeof raw === "string" ? normalizeResumeCommand(raw) : undefined;
    if (raw && !command) {
      console.warn("[lean-terminal] Claude session ID not valid. Not resumed.");
      new Notice("Claude session ID not valid. Not resumed.");
      return { resume: NO_RESUME, sessionCwd: spawnCwd, resumeDirUsed: false, autoRun: false };
    }
    // A command with a stored folder was collected while the setting was on. With
    // the setting off it must not run: nothing would check for a live session.
    if (!feature && opts?.resumeCwd !== undefined) {
      return { resume: NO_RESUME, sessionCwd: spawnCwd, resumeDirUsed: false, autoRun: false };
    }
    const resume: ResumeFields = {
      resumeCommand: command,
      resumeCwd: feature ? opts?.resumeCwd : undefined,
      resumePid: feature && command ? opts?.resumePid : undefined,
    };
    if (!command || !resume.resumeCwd) {
      // A picker or obsidian:// link command has no folder yet. With the setting on
      // it gets the tab's, so that it counts as collected if the setting is turned off.
      if (feature && command) resume.resumeCwd = opts?.cwd || spawnCwd;
      return { resume, sessionCwd: spawnCwd, resumeDirUsed: false, autoRun: true };
    }
    const plan = planTabCwd(resume.resumeCwd, this.cwd, isDirectory);
    if (plan.fellBack) {
      console.warn(`[lean-terminal] Claude folder not available: ${plan.stored}. Not resumed.`);
      new Notice(`Claude folder not available: ${plan.stored}. Not resumed.`);
      // The folder may only be late (a volume still mounting): keep the stored
      // resume for the next restore and skip this one.
      return { resume, sessionCwd: spawnCwd, resumeDirUsed: false, autoRun: false };
    }
    return { resume, sessionCwd: plan.spawn, resumeDirUsed: true, autoRun: true };
  }

  createTab(opts?: CreateTabOpts): TerminalSession {
    this.sessionCounter++;
    const id = `terminal-${this.sessionCounter}`;
    const name = opts?.name ?? `Terminal ${this.sessionCounter}`;
    const isDirectory = (p: string): boolean => requireNode("fs").statSync(p).isDirectory();
    const cwdPlan = planTabCwd(opts?.cwd, this.cwd, isDirectory);
    const { resume, sessionCwd, resumeDirUsed, autoRun } = this.planResumeSpawn(opts, cwdPlan.spawn, isDirectory);
    if (cwdPlan.fellBack) {
      console.warn(`[lean-terminal] Folder not available: ${cwdPlan.stored}. Opened ${sessionCwd} instead.`);
      if (!resumeDirUsed) {
        new Notice(`Folder not available: ${cwdPlan.stored}. Opened the vault root instead.`);
      }
    }

    const containerEl = this.terminalHostEl.createDiv({ cls: "terminal-session" });
    const { terminal, fitAddon, serializeAddon, searchAddon } = this.buildXterm(containerEl, opts);
    const pty = new PtyManager(this.pluginDir);
    const dragLabel = this.installDragDrop(containerEl, pty);
    const { overlayEl, toggleSearch, resultsDisposable } = this.buildSearchOverlay(containerEl, terminal, searchAddon);

    // Replay prior buffer (from persisted state) before the PTY produces new output.
    // The program that drew it is gone, so once it is parsed we move below the old
    // content and print a dim separator (#129); otherwise the new prompt lands
    // inside the old UI and looks like a frozen live session. The separator is
    // saved with the buffer, so each restore adds one more line of history.
    // PTY output that arrives during the replay is held (session.heldOutput) and
    // written after the separator, so ordering never depends on timing.
    if (opts?.bufferSerial) {
      terminal.write(opts.bufferSerial, () => {
        // finally: whatever happens, release the held output, or the tab would
        // never show anything again and the array would grow without bound.
        try {
          terminal.write(restoreSeparator(terminal));
        } catch (err) {
          console.error("Terminal: could not write the restore separator", err);
        } finally {
          const held = session.heldOutput;
          session.heldOutput = undefined;
          for (const chunk of held ?? []) terminal.write(chunk);
        }
      });
    }

    // Mark "output changed since last save" so the view's periodic timer can
    // trigger a save. We avoid calling requestSaveLayout on every write because
    // heavy output (e.g. Claude streaming) caused visible input lag when every
    // chunk scheduled a debounced save-which-serializes-the-whole-buffer.
    terminal.onWriteParsed(() => { this.outputDirty = true; });
    terminal.onResize(() => { this.outputDirty = true; });

    // Intercept clipboard shortcuts — Obsidian captures them before xterm.js
    this.installKeyHandler(terminal, id);
    const autocomplete = this.buildAutocomplete(terminal, pty, containerEl);

    const session: TerminalSession = {
      id,
      name,
      terminal,
      fitAddon,
      serializeAddon,
      pty,
      containerEl,
      color: opts?.color ?? "",
      cwd: cwdPlan.stored,
      ...resume,
      claude: new ResumeTracker(),
      parserDisposables: [],
      mode2031: false,
      pinned: opts?.pinned ?? false,
      autocomplete,
      dragLabel,
      searchAddon,
      overlayEl,
      toggleSearch,
      heldOutput: opts?.bufferSerial ? [] : undefined,
    };
    session.parserDisposables.push(resultsDisposable);
    // OSC 52 (#103): let TUIs such as Claude Code set the system clipboard.
    // Write-only: read queries get no reply (see osc52-clipboard.ts).
    session.parserDisposables.push(
      registerOsc52(terminal.parser, (text) => navigator.clipboard.writeText(text))
    );

    terminal.onSelectionChange(() => {
      if (!this.settings.copyOnSelect) return;
      const text = terminal.getSelection();
      if (text) void navigator.clipboard.writeText(text);
    });

    this.sessions.push(session);
    if (this.resumeFeatureOn()) this.installClaudeTracking(session, terminal);
    this.switchTab(id);
    this.renderTabBar();
    this.requestSaveLayout?.();

    // Fresh new tabs (no persisted buffer, no saved resumeCommand) run the global
    // startup command. A separate path (not session.resumeCommand) keeps it out of
    // serialized workspace state so it never re-fires on restore.
    if (!session.resumeCommand && !opts?.bufferSerial && this.settings.startupCommand) {
      this.setupStartupCommand(session, terminal, this.settings.startupCommand);
    }

    // Install the auto-resume OSC listener before the PTY spawns so the first
    // prompt's OSC 133 A is caught. Any tab with a `resumeCommand` set runs it
    // once the shell is ready. Callers that don't want this just omit the field.
    if (session.resumeCommand && autoRun) {
      this.setupAutoResume(session, terminal);
    }

    this.spawnPty(session, terminal, fitAddon, sessionCwd);
    return session;
  }

  switchTab(id: string): void {
    this.activeId = id;

    for (const session of this.sessions) {
      if (session.id === id) {
        session.containerEl.removeClass("terminal-session-hidden");
        // One rAF is enough here: the element is already in the DOM, we just
        // need to wait for the CSS visibility change to be painted before fit.
        window.requestAnimationFrame(() => {
          try {
            fitTerminalSession(session);
          } catch {
            // ignore
          }
          // Separate from the fit so a fit error cannot skip focusing the tab
          try {
            session.terminal.focus();
          } catch {
            // ignore
          }
        });
      } else {
        session.containerEl.addClass("terminal-session-hidden");
      }
    }

    this.renderTabBar();
    this.onActiveChange?.();
    this.requestSaveLayout?.();
  }

  private teardownSession(session: TerminalSession): void {
    session.claude.teardown(); // from here nothing clears the stored resume fields
    this.resumeClaims.release(session);
    session.autocomplete?.dispose();
    for (const d of session.parserDisposables) d.dispose();
    session.parserDisposables = [];
    session.pty.kill();
    session.terminal.dispose();
    session.containerEl.remove();
    session.dragLabel.remove();
  }

  // Used by the PTY exit handler. Bypasses the pin guard intentionally: pinning
  // protects against *user-initiated* close only. When the process itself exits
  // there is nothing left to protect, so the tab is always removed.
  private forceCloseTab(id: string): void {
    const idx = this.sessions.findIndex((s) => s.id === id);
    if (idx === -1) return;
    const session = this.sessions[idx];
    this.onSessionClose?.(this.captureSession(session));
    this.teardownSession(session);
    this.sessions.splice(idx, 1);
    if (this.activeId === id) {
      if (this.sessions.length > 0) {
        this.switchTab(this.sessions[Math.min(idx, this.sessions.length - 1)].id);
      } else {
        this.activeId = null;
      }
    }
    if (this.sessions.length === 0 && this.onTabsEmpty) {
      this.onTabsEmpty();
      return;
    }
    this.renderTabBar();
    this.requestSaveLayout?.();
  }

  closeTab(id: string): void {
    const idx = this.sessions.findIndex((s) => s.id === id);
    if (idx === -1) return;

    const session = this.sessions[idx];
    if (session.pinned) return;

    // Capture for recents BEFORE destroying (serialize needs a live xterm)
    this.onSessionClose?.(this.captureSession(session));
    this.teardownSession(session);
    this.sessions.splice(idx, 1);

    // Switch to adjacent tab if we closed the active one
    if (this.activeId === id) {
      if (this.sessions.length > 0) {
        const newIdx = Math.min(idx, this.sessions.length - 1);
        this.switchTab(this.sessions[newIdx].id);
      } else {
        this.activeId = null;
      }
    }

    if (this.sessions.length === 0 && this.onTabsEmpty) {
      this.onTabsEmpty();
      return;
    }

    this.renderTabBar();
    this.requestSaveLayout?.();
  }

  fitActive(): void {
    const active = this.getActiveSession();
    if (!active) return;
    try {
      fitTerminalSession(active);
    } catch {
      // ignore
    }
  }

  focusActive(): void {
    if (activeDocument.querySelector(".terminal-tab-rename-input")) return;
    this.getActiveSession()?.terminal.focus();
  }

  getActiveSession(): TerminalSession | null {
    return this.sessions.find((s) => s.id === this.activeId) || null;
  }

  getSessions(): TerminalSession[] {
    return this.sessions;
  }

  /**
   * Serialize all sessions into a form suitable for TerminalView.getState().
   * Buffer serialization is gated on the persistBuffer setting.
   */
  serializeSessions(): SavedTab[] {
    return this.sessions.map((s) => this.captureSession(s));
  }

  /** Index of the currently active session (0-based), or -1 if none. */
  getActiveIndex(): number {
    return this.sessions.findIndex((s) => s.id === this.activeId);
  }

  /** Activate a session by its position in the sessions array. */
  switchToIndex(index: number): void {
    if (index < 0 || index >= this.sessions.length) return;
    this.switchTab(this.sessions[index].id);
  }

  /**
   * Destroy all sessions. Pushes each to onSessionClose (recents) by default.
   * Pass `saveToRecents: false` when replacing tabs with restored state
   * (e.g. setState after onOpen's default-tab creation) to avoid polluting recents.
   */
  destroyAll(saveToRecents = true): void {
    activeDocument.querySelector(".lean-terminal-tab-context-menu")?.remove();
    for (const session of this.sessions) {
      if (saveToRecents) {
        this.onSessionClose?.(this.captureSession(session));
      }
      this.teardownSession(session);
    }
    this.sessions = [];
    this.activeId = null;
    this.stopClaudePoller();
  }

  private notifyCompletion(session: TerminalSession, exitCode: number): void {
    if (!this.settings.notifyOnCompletion) return;

    const status = exitCode === 0 ? "done" : `exit ${exitCode}`;
    playNotificationSound(this.settings.notificationSound, this.settings.notificationVolume);
    new Notice(`${session.name}: ${status}`);
  }

  private renameTab(id: string, labelEl: HTMLElement): void {
    const session = this.sessions.find((s) => s.id === id);
    if (!session) return;

    // Created via createEl on the label so the input lands in the same document
    // (popout windows have their own); replaceWith then moves it into place.
    const input = labelEl.createEl("input", {
      cls: "terminal-tab-rename-input",
      attr: { type: "text" },
    });
    input.value = session.name;

    labelEl.replaceWith(input);
    input.focus();
    input.select();

    const commit = () => {
      const newName = input.value.trim() || session.name;
      session.name = newName;
      this.renderTabBar();
      this.requestSaveLayout?.();
    };

    input.addEventListener("blur", commit);
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        input.blur();
      } else if (e.key === "Escape") {
        input.value = session.name;
        input.blur();
      }
    });
  }

  private showTabContextMenu(e: MouseEvent, sessionId: string, labelEl: HTMLElement): void {
    const session = this.sessions.find((s) => s.id === sessionId);
    if (!session) return;

    // Remove any existing context menu
    activeDocument.querySelector(".lean-terminal-tab-context-menu")?.remove();

    // createEl on body appends immediately; the menu is fully populated within
    // this same synchronous task, so nothing unfinished ever paints.
    const menu = activeDocument.body.createDiv({ cls: "lean-terminal-tab-context-menu" });
    menu.style.left = `${e.pageX}px`;
    menu.style.top = `${e.pageY}px`;

    // Rename option
    const renameItem = menu.createDiv({ cls: "lean-terminal-ctx-item", text: "Rename" });
    renameItem.addEventListener("click", () => {
      menu.remove();
      this.renameTab(sessionId, labelEl);
    });

    // Pin / Unpin option
    const pinItem = menu.createDiv({
      cls: "lean-terminal-ctx-item",
      text: session.pinned ? "Unpin" : "Pin",
    });
    pinItem.addEventListener("click", () => {
      session.pinned = !session.pinned;
      this.renderTabBar();
      this.requestSaveLayout?.();
      menu.remove();
    });

    // Color submenu
    menu.createDiv({ cls: "lean-terminal-ctx-item lean-terminal-ctx-color-label", text: "Color" });
    const colorRow = menu.createDiv({ cls: "lean-terminal-ctx-color-row" });

    for (const c of this.settings.tabColors) {
      const swatch = colorRow.createDiv({ cls: "lean-terminal-ctx-swatch" });
      if (c.value) {
        swatch.style.background = c.value;
      } else {
        swatch.classList.add("lean-terminal-ctx-swatch-none");
      }
      if (session.color === c.value) {
        swatch.classList.add("active");
      }
      swatch.title = c.name;
      swatch.addEventListener("click", () => {
        session.color = c.value;
        // Picking a new color reapplies the session theme so a tinted
        // background reflects the new swatch immediately.
        session.terminal.options.theme = resolveSessionTheme(session, this.settings, this.themeRegistry);
        this.renderTabBar();
        this.requestSaveLayout?.();
        menu.remove();
      });
    }

    // Close on click outside
    const close = (evt: MouseEvent) => {
      if (!menu.contains(evt.target as Node)) {
        menu.remove();
        activeDocument.removeEventListener("click", close, true);
      }
    };
    window.setTimeout(() => activeDocument.addEventListener("click", close, true), 0);
  }

  updateBackgroundColor(): void {
    for (const session of this.sessions) {
      session.terminal.options.theme = resolveSessionTheme(session, this.settings, this.themeRegistry);
    }
  }

  /** Re-apply the full theme to all sessions (used when Obsidian switches dark/light). */
  updateTheme(): void {
    const isDark = isObsidianDark();
    for (const session of this.sessions) {
      session.terminal.options.theme = resolveSessionTheme(session, this.settings, this.themeRegistry);

      // Notify child apps that opted into Mode 2031 color-scheme-change updates
      if (session.mode2031) {
        const mode = isDark ? 1 : 2; // 1 = dark, 2 = light
        session.pty.write(`${ESC}[?997;${mode}n`);
      }
    }
  }

  updateCopyOnSelect(): void {
    // no-op: onSelectionChange listeners read this.settings.copyOnSelect at call time
  }

  updateLineHeight(): void {
    for (const session of this.sessions) {
      session.terminal.options.lineHeight = this.settings.lineHeight;
    }
  }

  updateMinimumContrastRatio(): void {
    const ratio = normalizeContrastRatio(this.settings.minimumContrastRatio);
    for (const session of this.sessions) {
      session.terminal.options.minimumContrastRatio = ratio;
    }
  }

  private renderTabBar(): void {
    this.tabBarEl.empty();

    for (const session of this.sessions) {
      const classes = ["terminal-tab"];
      if (session.id === this.activeId) classes.push("active");
      if (session.pinned) classes.push("terminal-tab--pinned");
      if (session.color) classes.push("terminal-tab--colored");
      const tab = this.tabBarEl.createDiv({ cls: classes.join(" ") });

      // Tab color drives two CSS variables. All visual rules (border + tinted
      // fill across idle/hover/active states) live in styles.css so we don't
      // hardcode opacity values here.
      if (session.color) {
        tab.style.setProperty("--tab-accent", session.color);
        const def = findTabColor(this.settings.tabColors, session.color);
        tab.style.setProperty("--tab-color-intensity", String(def?.tintStrength ?? DEFAULT_TINT_STRENGTH));
      }

      const label = tab.createSpan({ cls: "terminal-tab-label", text: session.name });
      tab.addEventListener("click", () => this.switchTab(session.id));
      tab.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.showTabContextMenu(e, session.id, label);
      });

      if (session.pinned) {
        tab.createSpan({ cls: "terminal-tab-pin-icon", text: "\u{1F512}" });
      }

      if (!session.pinned) {
        const closeBtn = tab.createSpan({ cls: "terminal-tab-close", text: "×" });
        closeBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.closeTab(session.id);
        });
      }

      if (this.sessions.length > 1) {
        tab.draggable = true;

        tab.addEventListener("dragstart", (e) => {
          this.dragSrcId = session.id;
          tab.classList.add("dragging");
          e.dataTransfer?.setDragImage(tab, 0, 0);
        });

        tab.addEventListener("dragend", () => {
          this.dragSrcId = null;
          tab.classList.remove("dragging");
          this.tabBarEl.querySelectorAll(".drag-over").forEach((el) =>
            el.classList.remove("drag-over")
          );
        });

        tab.addEventListener("dragover", (e) => {
          e.preventDefault();
          if (this.dragSrcId && this.dragSrcId !== session.id) {
            tab.classList.add("drag-over");
          }
        });

        tab.addEventListener("dragleave", () => {
          tab.classList.remove("drag-over");
        });

        tab.addEventListener("drop", (e) => {
          e.preventDefault();
          tab.classList.remove("drag-over");
          if (!this.dragSrcId || this.dragSrcId === session.id) return;
          const srcIndex = this.sessions.findIndex((s) => s.id === this.dragSrcId);
          const dstIndex = this.sessions.findIndex((s) => s.id === session.id);
          if (srcIndex === -1 || dstIndex === -1) return;
          const [moved] = this.sessions.splice(srcIndex, 1);
          this.sessions.splice(dstIndex, 0, moved);
          this.renderTabBar();
          this.requestSaveLayout?.();
        });
      }
    }

    const addBtn = this.tabBarEl.createDiv({ cls: "terminal-new-tab", text: "+" });
    addBtn.addEventListener("click", () => this.createTab());
  }
}
