# Claude Code Integration

Disabled by default. When enabled in settings, the plugin:

- Scans `~/.claude/projects/` for conversation sessions associated with the current vault
- Generates a markdown registry note on demand (**Refresh Claude session registry** command) with clickable Resume links
- Registers the `obsidian://lean-terminal?resume=<session-id>` URI so links in the registry (or any note) open a new terminal tab and run `claude --resume <session-id>` once the shell is ready
- Includes Claude sessions alongside recently closed tabs in the **Restore recent terminal session** picker, sorted by most recent

Sessions started by typing `claude` manually inside a tab are not auto-tracked, but appear in the picker on its next open (the scan runs fresh each time) - click to resume.

## Resume on restore

Off by default (setting **Resume Claude sessions on restore**). macOS and Linux only; on Windows the setting does nothing.

When on:

- **The view survives a disable/enable or an update.** On unload the plugin saves each terminal pane's state to `unload-state.json` in its folder and reopens it at the next load. A terminal you closed on purpose (the close button, **Close terminal**, closing the last tab) stays closed. Panes reopen in the default location, not where they were.
- **Each tab learns its Claude session.** Every few seconds, and whenever the tab title changes, the plugin looks for a Claude Code process that is the tab's shell or one of its direct children, reads `~/.claude/sessions/<pid>.json`, and stores `claude --resume <session id>` plus the folder Claude was started in. A `/clear` inside Claude updates it. Claude started deeper (via `npx`, a subshell, or a `claude -p` run from Claude's own Bash tool) is not tracked.
- **Restore** spawns the shell in Claude's folder and resumes the same session, with no picker. Tabs at a plain prompt come back as plain shells. The stored command is kept, so a second restart resumes again; it is dropped when Claude exits, when the resume fails, or when the session's folder is gone.
- **A session that is still running elsewhere is not resumed**: you get a "Claude session still running elsewhere" notice. A tab's own Claude that is still exiting after a disable is waited for, up to 10 seconds. If two tabs held the same session, only the first to reach its prompt resumes it; the other shows the notice.

The plugin reads Claude Code's per-process files in `~/.claude/sessions/`, which Claude Code does not document. If they are missing or change shape, the feature does nothing and tabs behave as before.
