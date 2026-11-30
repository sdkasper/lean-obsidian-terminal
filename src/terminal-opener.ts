import type { Workspace, WorkspaceLeaf } from "obsidian";
import type TerminalPlugin from "./main";
import type { TerminalPluginSettings } from "./settings";
import type { CreateTabOpts } from "./terminal-tab-manager";
import type { TerminalView } from "./terminal-view";
import { VIEW_TYPE_TERMINAL } from "./constants";

/**
 * The leaf a new terminal view opens in, per the "Default location" setting.
 * Shared by every path that opens a fresh view (toggle, open-at-folder, URI
 * resume, recent-session picker) so they all honour the same four values.
 */
export function leafForLocation(
  workspace: Pick<Workspace, "getRightLeaf" | "getLeaf">,
  location: TerminalPluginSettings["defaultLocation"]
): WorkspaceLeaf | null {
  switch (location) {
    case "right":       return workspace.getRightLeaf(false);
    case "tab":         return workspace.getLeaf("tab");
    case "split-right": return workspace.getLeaf("split", "vertical");
    default:            return workspace.getLeaf("split", "horizontal"); // "bottom"
  }
}

/**
 * Open a tab in the existing terminal view, or open a fresh view and replace
 * its default tab with our opts. We can't round-trip opts through setViewState's
 * state field because CreateTabOpts fields like `runResumeCommand` aren't part
 * of SavedTab — they're transient creation hints. Destroy-and-recreate
 * preserves them; the default tab has no user activity yet, so saveToRecents=false.
 */
export async function openTabOrView(plugin: TerminalPlugin, opts: CreateTabOpts): Promise<void> {
  const existingLeaves = plugin.app.workspace.getLeavesOfType(VIEW_TYPE_TERMINAL);
  if (existingLeaves.length > 0) {
    const view = existingLeaves[0].view as TerminalView;
    const manager = view.getTabManager();
    if (manager) {
      manager.createTab(opts);
      void plugin.app.workspace.revealLeaf(existingLeaves[0]);
      return;
    }
  }

  const leaf = leafForLocation(plugin.app.workspace, plugin.settings.defaultLocation);
  if (!leaf) return;

  await leaf.setViewState({ type: VIEW_TYPE_TERMINAL, active: true });
  void plugin.app.workspace.revealLeaf(leaf);

  const view = leaf.view as TerminalView;
  const manager = view.getTabManager();
  if (!manager) return;

  // onOpen just created a default tab (no saved state came in via setViewState);
  // replace it with our configured tab.
  manager.destroyAll(false);
  manager.createTab(opts);
}
