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
# Percent-encode every byte outside [A-Za-z0-9/._~-] so a folder name can't end the OSC (ESC, BEL, C1 ...).
__lot_urlpath() {
  local s="$1" out="" c i n
  case "$s" in
    *[!abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._~-]*) ;;
    *) __lot_url="$s"; return 0 ;;
  esac
  local lc_set="\${LC_ALL+x}" lc_old="\${LC_ALL-}"
  LC_ALL=C
  n=\${#s}
  for (( i = 0; i < n; i++ )); do
    c="\${s:i:1}"
    case "$c" in
      [abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._~-]) out+="$c" ;;
      *) printf -v c '%d' "'$c"; printf -v c '%%%02X' $(( c & 255 )); out+="$c" ;;
    esac
  done
  { if [ -n "$lc_set" ]; then LC_ALL="$lc_old"; else unset LC_ALL; fi; } 2>/dev/null
  __lot_url="$out"
}
__lot_osc7() { __lot_urlpath "$PWD"; printf '\\e]7;file://%s%s\\e\\\\' "$HOSTNAME" "$__lot_url"; }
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
# Percent-encode every byte outside [A-Za-z0-9/._~-] so a folder name can't end the OSC (ESC, BEL, C1 ...).
__lot_urlpath() {
  emulate -L zsh
  setopt nomultibyte
  local s="$1" out="" c h
  integer i
  typeset -g __lot_url
  if [[ "$s" != *[^abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._~-]* ]]; then __lot_url="$s"; return 0; fi
  for (( i = 1; i <= \${#s}; i++ )); do
    c="\${s[i]}"
    case "$c" in
      [abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789/._~-]) out+="$c" ;;
      *) h=$(( [##16] #c & 255 )); out+="%\${(l:2::0:)h}" ;;
    esac
  done
  __lot_url="$out"
}
__lot_osc7() { __lot_urlpath "$PWD"; printf '\\e]7;file://%s%s\\e\\\\' "$HOST" "$__lot_url"; }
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
    $p = [regex]::Replace($p, '[\\x00-\\x1f\\x7f-\\x9f%]', { param($m) -join ([Text.Encoding]::UTF8.GetBytes($m.Value) | ForEach-Object { '%{0:X2}' -f $_ }) })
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
