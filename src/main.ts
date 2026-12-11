import { FileSystemAdapter, Plugin, TFolder, WorkspaceLeaf, setIcon } from "obsidian";
import { VIEW_TYPE_TERMINAL } from "./constants";
import { TerminalView } from "./terminal-view";
import { TerminalSettingTab, DEFAULT_SETTINGS, type TerminalPluginSettings } from "./settings";
import { BinaryManager } from "./binary-manager";
import { ThemeRegistry } from "./theme-registry";
import { openRecentSessionPicker } from "./recent-sessions";
import { refreshClaudeRegistry, resumeClaudeSession } from "./claude-sessions";
import type { SavedViewState } from "./session-state";
import type { TerminalTabManager } from "./terminal-tab-manager";
import { KeyHandlerRegistry, type TerminalKeyHandler } from "./key-handler-registry";
import { requireNode, nodeProcess } from "./node-api";
import { pickTerminalLeaf } from "./terminal-leaf";
import { resolveLastSeen, shouldShowNotice } from "./update-notice";
import { UpdateNoticeModal } from "./update-notice-modal";
import { resumeSupported } from "./claude-resume";
import { UNLOAD_STATE_FILE, readUnloadState, writeUnloadState, deleteUnloadState } from "./unload-state";

// Public API types for downstream plugins (e.g. companion key-binding plugins).
export type { TerminalSession } from "./terminal-tab-manager";
export type { TerminalKeyHandler } from "./key-handler-registry";

export default class TerminalPlugin extends Plugin {
  settings: TerminalPluginSettings = DEFAULT_SETTINGS;
  binaryManager!: BinaryManager;
  themeRegistry!: ThemeRegistry;
  /** Shared across every terminal view/tab; drives the public registerKeyHandler API. */
  readonly keyHandlerRegistry = new KeyHandlerRegistry();
  private ribbonEl: HTMLElement | null = null;
  private themeObserver: MutationObserver | null = null;
  /** False on a fresh install (no data.json yet); read by the update notice. */
  private hadSavedData = false;
  /** Plugin folder; set in onload. Holds unload-state.json. */
  private pluginDir = "";
  /**
   * True when the cleanup registered last in onload captured the terminal state
   * (the views are being torn down for a disable/update, not closed by the user).
   * False when the capture failed or the setting is off.
   */
  unloading = false;

  /**
   * Public API. Register a key handler invoked on every keystroke in every terminal
   * tab — current and future — before the built-in autocomplete/search handling.
   *
   * Downstream usage:
   * ```ts
   * const leanTerm = this.app.plugins.plugins["lean-terminal"];
   * const unregister = leanTerm.registerKeyHandler((e, session) => {
   *   if (e.type !== "keydown") return true;
   *   if (e.altKey && e.key === "ArrowLeft") { session.pty.write("\x1bb"); return false; }
   *   return true;
   * });
   * // later, in your plugin's onunload: unregister();
   * ```
   *
   * Handlers run in registration order; the first to return `false` consumes the
   * event and stops the chain (including the built-in handler). Return `true` to pass
   * the event along. A handler that throws is logged and skipped.
   *
   * @returns an unregister function (idempotent). Call it in your plugin's onunload.
   */
  registerKeyHandler(handler: TerminalKeyHandler): () => void {
    return this.keyHandlerRegistry.register(handler);
  }

  async onload(): Promise<void> {
    await this.loadSettings();

    // Initialize binary manager
    const path = requireNode("path");
    const adapter = this.app.vault.adapter as FileSystemAdapter;
    const pluginDir = path.join(
      adapter.getBasePath(),
      this.app.vault.configDir, "plugins", this.manifest.id
    );
    this.pluginDir = pluginDir;
    this.binaryManager = new BinaryManager(pluginDir);
    this.binaryManager.checkInstalled();

    // Theme registry — loads optional themes.json from the plugin folder
    this.themeRegistry = new ThemeRegistry(pluginDir);
    await this.themeRegistry.load();

    // Register the terminal view
    this.registerView(VIEW_TYPE_TERMINAL, (leaf: WorkspaceLeaf) => {
      return new TerminalView(leaf, this);
    });

    // Ribbon icon
    this.ribbonEl = this.addRibbonIcon(this.settings.ribbonIcon, "Open Lean Terminal", () => {
      void this.activateTerminal();
    });

    // Commands
    this.addCommand({
      id: "open-terminal",
      name: "Open terminal",
      callback: () => void this.activateTerminal(),
    });

    this.addCommand({
      id: "close-terminal",
      name: "Close terminal",
      callback: () => this.closeTerminal(),
    });

    this.addCommand({
      id: "new-terminal-tab",
      name: "New terminal tab",
      callback: () => this.newTab(),
    });

    this.addCommand({
      id: "toggle-terminal",
      name: "Toggle terminal",
      callback: () => this.toggleTerminal(),
    });

    this.addCommand({
      id: "open-terminal-split",
      name: "Open terminal in new pane",
      callback: () => void this.openTerminalInNewPane(),
    });

    this.addCommand({
      id: "open-terminal-here",
      name: "Open terminal in current file's directory",
      checkCallback: (checking) => {
        if (!this.app.workspace.getActiveFile()) return false;
        if (!checking) void this.openTerminalHere();
        return true;
      },
    });

    this.addCommand({
      id: "restore-recent-terminal-session",
      name: "Restore recent terminal session",
      callback: () => void openRecentSessionPicker(this),
    });

    this.addCommand({
      id: "refresh-claude-session-registry",
      name: "Refresh Claude session registry",
      callback: () => void refreshClaudeRegistry(this),
    });

    // Tab navigation commands
    this.addCommand({
      id: "next-terminal-tab",
      name: "Next terminal tab",
      callback: () => this.navigateTerminalTab(1),
    });

    this.addCommand({
      id: "prev-terminal-tab",
      name: "Previous terminal tab",
      callback: () => this.navigateTerminalTab(-1),
    });

    this.addCommand({
      id: "first-terminal-tab",
      name: "Go to first terminal tab",
      callback: () => {
        const mgr = this.getActiveTabManager();
        if (!mgr) return;
        mgr.switchToIndex(0);
      },
    });

    this.addCommand({
      id: "last-terminal-tab",
      name: "Go to last terminal tab",
      callback: () => {
        const mgr = this.getActiveTabManager();
        if (!mgr) return;
        mgr.switchToIndex(mgr.getSessions().length - 1);
      },
    });

    for (let i = 1; i <= 8; i++) {
      this.addCommand({
        id: `terminal-tab-${i}`,
        name: `Go to terminal tab ${i}`,
        callback: () => {
          const mgr = this.getActiveTabManager();
          if (!mgr) return;
          mgr.switchToIndex(i - 1);
        },
      });
    }

    // URI handler for clickable resume links in the registry note.
    // Gating happens inside resumeClaudeSession — the handler is always registered
    // so that flipping the setting doesn't require a plugin reload.
    this.registerObsidianProtocolHandler("lean-terminal", (params) => {
      if (params.resume) {
        void resumeClaudeSession(this, params.resume);
      } else if (params.cwd) {
        void this.openTerminalAt(decodeURIComponent(params.cwd));
      }
    });

    // Settings tab
    this.addSettingTab(new TerminalSettingTab(this.app, this));

    this.app.workspace.onLayoutReady(() => void this.maybeShowUpdateNotice());

    // Bring the terminal back after a disable/enable or an update. Runs at once when the
    // layout is already ready (re-enable); the 0 ms timer lets the old instance's detach
    // timer (queued in its onunload) run first.
    this.app.workspace.onLayoutReady(() => {
      window.setTimeout(() => void this.restoreUnloadedViews(), 0);
    });

    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, abstractFile) => {
        const vaultRelDir = abstractFile instanceof TFolder
          ? abstractFile.path
          : abstractFile.parent?.path ?? "";
        const pathMod = requireNode("path");
        const adapter = this.app.vault.adapter as FileSystemAdapter;
        const cwd = vaultRelDir
          ? pathMod.join(adapter.getBasePath(), vaultRelDir)
          : adapter.getBasePath();
        menu.addItem((item) =>
          item
            .setTitle("Open terminal here")
            .setIcon("terminal")
            .onClick(() => void this.openTerminalAt(cwd))
        );
      })
    );

    // Flush any pending layout save before Obsidian quits. Without this, a
    // typed-then-quickly-quit scenario loses the last few seconds of activity
    // because Obsidian's requestSaveLayout is debounced.
    // NOTE: requestSaveLayout is an UNDOCUMENTED Obsidian API (not in obsidian.d.ts).
    // It is the only way to force the debounced save to run; listed as an
    // exception in Plugin Requirements.md.
    this.registerEvent(
      this.app.workspace.on("quit", () => {
        void this.app.workspace.requestSaveLayout.run();
      })
    );

    // Keep terminal themes in sync with Obsidian's dark/light mode toggle.
    // Only fires when the dark/light class actually flips, not on every class change.
    let lastDark = activeDocument.body.classList.contains("theme-dark");
    this.themeObserver = new MutationObserver(() => {
      const isDark = activeDocument.body.classList.contains("theme-dark");
      if (isDark === lastDark) return;
      lastDark = isDark;
      this.updateTheme();
    });
    this.themeObserver.observe(activeDocument.body, { attributes: true, attributeFilter: ["class"] });

    // Capture the terminal for a disable/update. Obsidian runs registered cleanups
    // newest first and closes this plugin's views before onunload runs, so this
    // must stay the last thing onload registers: it runs while the tabs are alive.
    // Only a successful capture lets the views skip the recent-sessions picker:
    // with the setting off, or a failed write, the tabs go to recents as before.
    this.register(() => {
      this.unloading = this.captureUnloadState();
    });
  }

  onunload(): void {
    this.themeObserver?.disconnect();
    this.themeObserver = null;
    this.keyHandlerRegistry.clear();

    // Detach after a tick to avoid disrupting the settings modal
    window.setTimeout(() => {
      this.app.workspace.detachLeavesOfType(VIEW_TYPE_TERMINAL);
    }, 0);
  }

  /**
   * Keep the terminal view across a disable/update (resume-on-restore setting).
   * Synchronous and before the detach timer: the leaves still hold their state.
   * Written to a file of its own, never data.json (see unload-state.ts).
   */
  private resumeEnabled(): boolean {
    return resumeSupported(this.settings, nodeProcess.platform) && !!this.pluginDir;
  }

  private unloadStateFile(): string {
    return requireNode("path").join(this.pluginDir, UNLOAD_STATE_FILE);
  }

  /** True when the capture was written (or there was nothing to keep). */
  private captureUnloadState(): boolean {
    if (!this.resumeEnabled()) return false;
    try {
      const states = this.app.workspace
        .getLeavesOfType(VIEW_TYPE_TERMINAL)
        .map((leaf) => leaf.getViewState().state);
      writeUnloadState(requireNode("fs"), this.unloadStateFile(), states);
      return true;
    } catch (err) {
      console.error("[lean-terminal] Could not save the terminal state for reload:", err);
      return false;
    }
  }

  /**
   * Re-open one view per captured pane, once. Opens nothing when a terminal leaf
   * already exists (Obsidian restored it from the layout); deletes the file then too.
   */
  private async restoreUnloadedViews(): Promise<void> {
    if (!this.pluginDir) return;
    const fs = requireNode("fs");
    const file = this.unloadStateFile();
    if (!this.resumeEnabled()) {
      deleteUnloadState(fs, file); // a stale capture must not reopen later
      return;
    }
    const entries = readUnloadState(fs, file);
    if (entries === null) return;
    if (this.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL).length > 0) {
      deleteUnloadState(fs, file);
      return;
    }
    let opened = 0;
    for (const entry of entries) {
      const leaf = this.newTerminalLeaf();
      if (!leaf) continue;
      await leaf.setViewState({
        type: VIEW_TYPE_TERMINAL,
        state: entry as Record<string, unknown>,
      });
      opened++;
    }
    // entries.length === 0: the file existed but held nothing usable (corrupt or empty); drop it.
    if (opened > 0 || entries.length === 0) deleteUnloadState(fs, file);
  }

  private newTerminalLeaf(): WorkspaceLeaf | null {
    switch (this.settings.defaultLocation) {
      case "right":       return this.app.workspace.getRightLeaf(false);
      case "tab":         return this.app.workspace.getLeaf("tab");
      case "split-right": return this.app.workspace.getLeaf("split", "vertical");
      default:            return this.app.workspace.getLeaf("split", "horizontal");
    }
  }

  async activateTerminal(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL);
    if (existing.length > 0) {
      void this.app.workspace.revealLeaf(existing[0]);
      // Reveal alone does not move keyboard focus into the terminal, so the cursor
      // stays in the note editor. Make the leaf active with focus; TerminalView's
      // active-leaf-change handler then focuses the xterm input. This mirrors the
      // new-terminal path below, which focuses via setViewState({ active: true }).
      this.app.workspace.setActiveLeaf(existing[0], { focus: true });
      return;
    }

    let leaf: WorkspaceLeaf | null;
    switch (this.settings.defaultLocation) {
      case "right":
        leaf = this.app.workspace.getRightLeaf(false);
        break;
      case "tab":
        leaf = this.app.workspace.getLeaf("tab");
        break;
      case "split-right":
        leaf = this.app.workspace.getLeaf("split", "vertical");
        break;
      default: // "bottom"
        leaf = this.app.workspace.getLeaf("split", "horizontal");
        break;
    }

    if (leaf) {
      const savedState = this.settings.lastViewState;
      await leaf.setViewState({
        type: VIEW_TYPE_TERMINAL,
        active: true,
        state: (savedState ?? {}) as Record<string, unknown>,
      });
      void this.app.workspace.revealLeaf(leaf);

      if (savedState) {
        this.settings.lastViewState = undefined;
        void this.saveSettings();
      }
    }
  }

  closeTerminal(): void {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL);
    if (leaves.length > 0) {
      const view = leaves[0].view as TerminalView;
      const state = view.getState();
      if (Array.isArray(state.tabs) && state.tabs.length > 0 && typeof state.activeIndex === "number") {
        this.settings.lastViewState = state as unknown as SavedViewState;
        void this.saveSettings();
      }
    }
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_TERMINAL);
  }

  toggleTerminal(): void {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL);
    if (existing.length > 0) {
      this.closeTerminal();
    } else {
      void this.activateTerminal();
    }
  }

  /** The terminal pane a tab command should act on: focused pane, else active, else first (#104). */
  private getTargetTerminalLeaf(): WorkspaceLeaf | null {
    return pickTerminalLeaf(
      this.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL),
      activeDocument.activeElement,
      this.app.workspace.getActiveViewOfType(TerminalView)
    );
  }

  private newTab(): void {
    const leaf = this.getTargetTerminalLeaf();
    if (leaf) {
      (leaf.view as TerminalView).createNewTab();
    } else {
      // Open terminal first, then it auto-creates a tab
      void this.activateTerminal();
    }
  }

  async openTerminalInNewPane(): Promise<void> {
    const leaf = this.app.workspace.getLeaf("split", "horizontal");
    if (leaf) {
      await leaf.setViewState({ type: VIEW_TYPE_TERMINAL, active: true });
      void this.app.workspace.revealLeaf(leaf);
    }
  }

  private getActiveTabManager(): TerminalTabManager | null {
    const leaf = this.getTargetTerminalLeaf();
    return leaf ? ((leaf.view as TerminalView).getTabManager() ?? null) : null;
  }

  private navigateTerminalTab(delta: -1 | 1): void {
    const mgr = this.getActiveTabManager();
    if (!mgr) return;
    const count = mgr.getSessions().length;
    if (count < 2) return;
    const next = ((mgr.getActiveIndex() + delta) + count) % count;
    mgr.switchToIndex(next);
  }

  private getActiveFileDirCwd(): string | null {
    const file = this.app.workspace.getActiveFile();
    if (!file) return null;
    const path = requireNode("path");
    const adapter = this.app.vault.adapter as FileSystemAdapter;
    const vaultRelDir = file.parent?.path ?? "";
    return vaultRelDir
      ? path.join(adapter.getBasePath(), vaultRelDir)
      : adapter.getBasePath();
  }

  private async openTerminalAt(cwd: string): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL);
    if (existing.length > 0) {
      const view = existing[0].view as TerminalView;
      void this.app.workspace.revealLeaf(existing[0]);
      view.createNewTab({ cwd });
      return;
    }

    let leaf: WorkspaceLeaf | null;
    switch (this.settings.defaultLocation) {
      case "right":       leaf = this.app.workspace.getRightLeaf(false); break;
      case "tab":         leaf = this.app.workspace.getLeaf("tab"); break;
      case "split-right": leaf = this.app.workspace.getLeaf("split", "vertical"); break;
      default:            leaf = this.app.workspace.getLeaf("split", "horizontal"); break;
    }
    if (!leaf) return;

    await leaf.setViewState({
      type: VIEW_TYPE_TERMINAL,
      active: true,
      state: { tabs: [{ name: "Terminal 1", color: "", cwd }], activeIndex: 0 },
    });
    void this.app.workspace.revealLeaf(leaf);
  }

  private async openTerminalHere(): Promise<void> {
    const cwd = this.getActiveFileDirCwd();
    if (!cwd) return;
    await this.openTerminalAt(cwd);
  }

  /**
   * Shows the one-time support pop-up after a minor or major update, then
   * records the current version. Fresh installs record it silently.
   */
  private async maybeShowUpdateNotice(): Promise<void> {
    const current = this.manifest.version;
    const lastSeen = resolveLastSeen(this.settings.lastSeenVersion, this.hadSavedData);
    if (lastSeen === current) return;
    if (this.settings.showUpdateNotice && shouldShowNotice(lastSeen, current)) {
      new UpdateNoticeModal(this.app, current).open();
    }
    this.settings.lastSeenVersion = current;
    await this.saveSettings();
  }

  async loadSettings(): Promise<void> {
    const saved = await this.loadData() as Partial<TerminalPluginSettings> | null;
    this.hadSavedData = saved != null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);
    // tabColors is the only array in settings. Object.assign is shallow,
    // so on a fresh install (data.json has no tabColors) the merged
    // settings would share the reference with DEFAULT_SETTINGS, and any
    // push/filter mutation would leak into the module-level default.
    // Deep-clone here so the default array stays immutable.
    this.settings.tabColors = this.settings.tabColors.map((c) => ({ ...c }));
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  updateTerminalBackgrounds(): void {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL);
    for (const leaf of leaves) {
      const view = leaf.view as TerminalView;
      view.updateBackgroundColor();
    }
  }

  updateTabBarPosition(): void {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL);
    for (const leaf of leaves) {
      (leaf.view as TerminalView).applyTabBarPosition();
    }
  }

  updateIcon(name: string): void {
    const safeName = name || "terminal";
    if (this.ribbonEl) setIcon(this.ribbonEl, safeName);
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL)) {
      // tabHeaderInnerIconEl is undocumented but stable across Obsidian versions
      const iconEl = (leaf as WorkspaceLeaf & { tabHeaderInnerIconEl?: HTMLElement }).tabHeaderInnerIconEl;
      if (iconEl) setIcon(iconEl, safeName);
    }
  }

  updateCopyOnSelect(): void {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL);
    for (const leaf of leaves) {
      const view = leaf.view as TerminalView;
      view.updateCopyOnSelect();
    }
  }

  updateTheme(): void {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL);
    for (const leaf of leaves) {
      (leaf.view as TerminalView).getTabManager()?.updateTheme();
    }
  }

  updateLineHeight(): void {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL);
    for (const leaf of leaves) {
      (leaf.view as TerminalView).updateLineHeight();
    }
  }

  updateMinimumContrastRatio(): void {
    const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL);
    for (const leaf of leaves) {
      (leaf.view as TerminalView).updateMinimumContrastRatio();
    }
  }
}
