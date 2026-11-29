import { Platform } from "obsidian";
import { requireNode, nodeProcess } from "./node-api";

/**
 * Shell integration for OSC 133 command detection.
 * Init scripts are embedded as string constants and written to the plugin
 * directory on first use, so no extra files need to ship in the release.
 */

const BASH_SCRIPT = `
# Lean Terminal - shell integration for bash
if [ -n "$__LOT_SHELL_INTEGRATION" ]; then return 0 2>/dev/null || exit 0; fi
__LOT_SHELL_INTEGRATION=1
__lot_osc7() { printf '\\e]7;file://%s%s\\e\\\\' "$HOSTNAME" "$PWD"; }
__lot_prompt_command() {
  local ec="$?"
  printf '\\e]133;D;%s\\e\\\\' "$ec"
  printf '\\e]133;A\\e\\\\'
  __lot_osc7
}
if [ -n "$PROMPT_COMMAND" ]; then
  PROMPT_COMMAND="__lot_prompt_command;\${PROMPT_COMMAND}"
else
  PROMPT_COMMAND="__lot_prompt_command"
fi
PS0='$(__lot_preexec)'
__lot_preexec() { printf '\\e]133;B\\e\\\\'; }
printf '\\e]133;A\\e\\\\'
__lot_osc7
`.trim();

const ZSH_SCRIPT = `
# Lean Terminal - shell integration for zsh
if [[ -n "$__LOT_SHELL_INTEGRATION" ]]; then return 0; fi
__LOT_SHELL_INTEGRATION=1
if [[ -n "$__LOT_USER_ZDOTDIR" ]]; then
  ZDOTDIR="$__LOT_USER_ZDOTDIR"
  [[ -f "$ZDOTDIR/.zshrc" ]] && source "$ZDOTDIR/.zshrc"
elif [[ -f "$HOME/.zshrc" ]]; then
  source "$HOME/.zshrc"
fi
__lot_osc7() { printf '\\e]7;file://%s%s\\e\\\\' "$HOST" "$PWD"; }
__lot_precmd() {
  local ec="$?"
  printf '\\e]133;D;%s\\e\\\\' "$ec"
  printf '\\e]133;A\\e\\\\'
  __lot_osc7
}
__lot_preexec() { printf '\\e]133;B\\e\\\\'; }
autoload -Uz add-zsh-hook
add-zsh-hook precmd __lot_precmd
add-zsh-hook preexec __lot_preexec
add-zsh-hook chpwd __lot_osc7
printf '\\e]133;A\\e\\\\'
__lot_osc7
`.trim();

const PWSH_SCRIPT = `
# Lean Terminal - shell integration for PowerShell
if ($env:__LOT_SHELL_INTEGRATION) { return }
$env:__LOT_SHELL_INTEGRATION = "1"
$__lot_esc = [char]27
$__lot_original_prompt = $function:prompt
function __lot_osc7 {
    if ($PWD.Provider.Name -ne 'FileSystem') { return }
    $p = $PWD.ProviderPath.Replace('\\', '/')
    if ($p -match '^[A-Za-z]:') { $p = "/$p" }
    [Console]::Out.Write("$__lot_esc]7;file://$p$__lot_esc\\")
}
function prompt {
    $ec = $global:LASTEXITCODE
    [Console]::Out.Write("$__lot_esc]133;D;$ec$__lot_esc\\")
    [Console]::Out.Write("$__lot_esc]133;A$__lot_esc\\")
    __lot_osc7
    $result = & $__lot_original_prompt
    [Console]::Out.Write("$__lot_esc]133;B$__lot_esc\\")
    return $result
}
[Console]::Out.Write("$__lot_esc]133;A$__lot_esc\\")
__lot_osc7
`.trim();

function joinPath(...parts: string[]): string {
  return requireNode("path").join(...parts);
}

/** Write a script to disk if it doesn't exist or has changed. */
function ensureScript(dir: string, filename: string, content: string): string {
  const fs = requireNode("fs");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = joinPath(dir, filename);
  try {
    const existing = fs.readFileSync(filePath, "utf-8");
    if (existing === content) return filePath;
  } catch {
    // file doesn't exist yet
  }
  fs.writeFileSync(filePath, content, "utf-8");
  return filePath;
}

interface ShellIntegrationResult {
  env: Record<string, string>;
  args: string[];
}

/**
 * Returns extra env vars and args to inject shell integration hooks.
 * Scripts are materialized to pluginDir/shell-integration/ on demand.
 */
export function getShellIntegration(
  shellPath: string,
  pluginDir: string
): ShellIntegrationResult {
  const lower = shellPath.toLowerCase();
  const scriptDir = joinPath(pluginDir, "shell-integration");

  if (Platform.isWin) {
    if (lower.includes("pwsh") || lower.includes("powershell")) {
      const initPath = ensureScript(scriptDir, "pwsh-init.ps1", PWSH_SCRIPT);
      return {
        env: {},
        args: ["-NoLogo", "-NoExit", "-ExecutionPolicy", "Bypass", "-File", initPath],
      };
    }
    // cmd.exe — no hook support
    return { env: {}, args: [] };
  }

  // macOS / Linux
  if (lower.includes("zsh") || lower.endsWith("/zsh")) {
    const initFile = ensureScript(scriptDir, "zsh-init.zsh", ZSH_SCRIPT);
    // Use the user's ZDOTDIR if set; otherwise let zsh resolve $HOME at runtime.
    // Passing an empty __LOT_USER_ZDOTDIR lets ZSH_SCRIPT's elif branch source $HOME/.zshrc.
    const customZdotdir = nodeProcess.env.ZDOTDIR;
    const scriptZdotdir = customZdotdir || "${HOME}";
    ensureScript(scriptDir, ".zshenv",   `[[ -f "${scriptZdotdir}/.zshenv"   ]] && source "${scriptZdotdir}/.zshenv"\n`);
    ensureScript(scriptDir, ".zprofile", `[[ -f "${scriptZdotdir}/.zprofile" ]] && source "${scriptZdotdir}/.zprofile"\n`);
    ensureScript(scriptDir, ".zshrc",    `source "${initFile}"\n`);
    return {
      env: {
        __LOT_USER_ZDOTDIR: customZdotdir ?? "",
        ZDOTDIR: scriptDir,
      },
      args: [],
    };
  }

  if (lower.includes("bash") || lower.endsWith("/bash") || lower.endsWith("/sh")) {
    const initPath = ensureScript(scriptDir, "bash-init.sh", BASH_SCRIPT);
    return {
      env: { BASH_ENV: initPath },
      args: [],
    };
  }

  return { env: {}, args: [] };
}
