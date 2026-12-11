# URI Handler

The plugin registers the `obsidian://lean-terminal` protocol handler, usable from any note link, dashboard button, or external script:

| Parameter | Description | Example |
|-----------|-------------|---------|
| `cwd` | Open a terminal tab in the given directory (URL-encoded path) | `obsidian://lean-terminal?cwd=%2Fhome%2Fuser%2Fprojects%2Fmy-app` |
| `resume` | Open a terminal tab and run `claude --resume <session-id>` once the shell is ready (requires Claude integration enabled). Starts in the vault root unless `cwd` is given as well | `obsidian://lean-terminal?resume=<uuid>` |
| `resume` + `cwd` | Same, but the tab starts in `cwd`. Use it for sessions that ran outside the vault: Claude Code finds the session from any directory but keeps working in the directory it was started in. A missing directory falls back to the vault root with a notice. The command itself never changes: only a validated session UUID reaches the shell | `obsidian://lean-terminal?resume=<uuid>&cwd=%2Fhome%2Fuser%2Fprojects%2Fmy-app` |

The `cwd` parameter is useful for dashboards and launchers. In an Obsidian note with Dataview JS or a custom button plugin:

```js
app.workspace.openLinkText("obsidian://lean-terminal?cwd=" + encodeURIComponent("/path/to/project"), "");
```

Or as a plain Markdown link (paths must be URL-encoded):

```markdown
[Open project terminal](obsidian://lean-terminal?cwd=%2Fpath%2Fto%2Fproject)
```

If the terminal panel is already open, the URI opens a new tab in the target directory. If it is closed, a fresh panel opens there.
