import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Platform } from "obsidian";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getShellIntegration } from "./shell-integration";
import { parseOsc7 } from "./tab-title";

describe("PowerShell integration", () => {
  let writtenScript = "";

  beforeEach(() => {
    Platform.isWin = true;
    writtenScript = "";
    vi.stubGlobal("window", {
      require: (id: string) => {
        if (id === "path") return { join: (...parts: string[]) => parts.join("\\") };
        if (id === "fs") {
          return {
            mkdirSync: () => undefined,
            readFileSync: () => { throw new Error("ENOENT"); },
            writeFileSync: (_path: string, content: string) => { writtenScript = content; },
          };
        }
        throw new Error(`Unexpected module: ${id}`);
      },
    });
  });

  it("writes OSC markers with a PowerShell 5.1-compatible escape character", () => {
    getShellIntegration("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "C:\\plugin");

    expect(writtenScript).toContain("$__lot_esc = [char]27");
    expect(writtenScript).not.toContain("`e]133");
    expect(writtenScript).toContain("$__lot_esc]133;D;$ec$__lot_esc\\");
  });

  it("reports the current folder with OSC 7", () => {
    getShellIntegration("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "C:\\plugin");

    expect(writtenScript).toContain("$__lot_esc]7;file://$p$__lot_esc\\");
    expect(writtenScript).toContain("ProviderPath");
    expect(writtenScript).toContain("Replace('\\', '/')");
  });
});

// ---- OSC 7 percent-encoding (a folder name must not be able to end the sequence) ----

function captureScripts(shell: string): Record<string, string> {
  const written: Record<string, string> = {};
  vi.stubGlobal("window", {
    require: (id: string) => {
      if (id === "path") return { join: (...parts: string[]) => parts.join("/") };
      if (id === "fs") {
        return {
          mkdirSync: () => undefined,
          readFileSync: () => { throw new Error("ENOENT"); },
          writeFileSync: (p: string, content: string) => { written[p.split("/").pop() ?? p] = content; },
        };
      }
      throw new Error(`Unexpected module: ${id}`);
    },
  });
  Platform.isWin = false;
  getShellIntegration(shell, "/plugin");
  return written;
}

/**
 * Splits terminal output the way xterm.js does: an OSC starts at ESC ] or U+009D and ends at
 * any ESC, BEL, CAN, SUB or C1 code (U+0080-U+009F). Returns the payloads and any other text.
 */
function oscTokens(out: string): { payloads: string[]; other: string } {
  const payloads: string[] = [];
  let other = "";
  let i = 0;
  while (i < out.length) {
    const c = out.charCodeAt(i);
    const startsOsc = (c === 0x1b && out[i + 1] === "]") || c === 0x9d;
    if (!startsOsc) { other += out[i]; i++; continue; }
    i += c === 0x1b ? 2 : 1;
    let payload = "";
    while (i < out.length) {
      const d = out.charCodeAt(i);
      if (d === 0x1b || d === 0x07 || d === 0x18 || d === 0x1a || (d >= 0x80 && d <= 0x9f)) break;
      payload += out[i];
      i++;
    }
    if (i < out.length) {
      if (out.charCodeAt(i) === 0x1b && out[i + 1] === "\\") i += 2; else i++;
    }
    payloads.push(payload);
  }
  return { payloads, other };
}

describe("OSC 7 integration text", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("bash and zsh never print the raw $PWD in the OSC 7 sequence", () => {
    const bash = captureScripts("/bin/bash")["bash-init.sh"];
    const zsh = captureScripts("/bin/zsh")["zsh-init.zsh"];
    expect(bash).toContain("__lot_urlpath");
    expect(zsh).toContain("__lot_urlpath");
    expect(bash).not.toContain('"$HOSTNAME" "$PWD"');
    expect(zsh).not.toContain('"$HOST" "$PWD"');
  });

  it("PowerShell encodes %, C0 and C1 controls with the exact pattern", () => {
    Platform.isWin = true;
    let script = "";
    vi.stubGlobal("window", {
      require: (id: string) => {
        if (id === "path") return { join: (...parts: string[]) => parts.join("\\") };
        return {
          mkdirSync: () => undefined,
          readFileSync: () => { throw new Error("ENOENT"); },
          writeFileSync: (_p: string, content: string) => { script = content; },
        };
      },
    });
    getShellIntegration("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe", "C:\\plugin");
    expect(script).toContain("'[\\x00-\\x1f\\x7f-\\x9f%]'");
    expect(script).not.toContain("\0");
    expect(script).toContain("Replace('\\', '/')");
  });
});

const execOk = (file: string): boolean => {
  try {
    execFileSync(file, ["-c", "exit 0"], { stdio: "ignore", timeout: 20000 });
    return true;
  } catch {
    return false;
  }
};

const FOLDERS = [
  "a b", "a%20b", "%41", "\u00e9\u65e5\u672c", "x\x1b]52;c;TE9ULVBXTkVE\x07y", "\x1b]0;FAKE\x07",
  "q\u009cr", "q\u009dr", "q\u009br", "it's \"q\"", "$(echo X)", "*star", "-dash", "~t", "nl\nx",
  "can\x18x", "sub\x1ax", "#?;\\x", "plain-name_1.0", `long ${"x".repeat(200)}`,
];

/** What the encoder must produce: every UTF-8 byte outside [A-Za-z0-9/._~-] as %XX (upper-case hex). */
function expectedEncoding(path: string): string {
  let out = "";
  for (const b of Buffer.from(path, "utf8")) {
    const ch = String.fromCharCode(b);
    out += /[A-Za-z0-9/._~-]/.test(ch) ? ch : `%${b.toString(16).toUpperCase().padStart(2, "0")}`;
  }
  return out;
}

/** Explicit env: no BASH_ENV, ENV, ZDOTDIR or __LOT_* so the test can't pick up an old snippet. */
function cleanEnv(home: string, extra: Record<string, string>): Record<string, string> {
  return { HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ...extra };
}

for (const shell of [
  { name: "bash", bin: "/bin/bash", args: ["--noprofile", "--norc"], file: "bash-init.sh", hostVar: "HOSTNAME" },
  { name: "zsh", bin: "/bin/zsh", args: ["-f"], file: "zsh-init.zsh", hostVar: "HOST" },
]) {
  describe.skipIf(process.platform === "win32" || !existsSync(shell.bin) || !execOk(shell.bin))(
    `OSC 7 in real ${shell.name}`,
    () => {
      // Made in beforeAll, not while collecting: a skipped suite never runs afterAll, so it would leak the folder.
      let root = "";
      let home = "";
      let scriptPath = "";
      beforeAll(() => {
        root = mkdtempSync(join(tmpdir(), "lot-osc7-"));
        home = join(root, "home");
        mkdirSync(home);
        scriptPath = join(root, shell.file);
        Platform.isWin = false;
        writeFileSync(scriptPath, captureScripts(shell.bin)[shell.file]);
        vi.unstubAllGlobals();
      });
      afterAll(() => { rmSync(root, { recursive: true, force: true }); });

      const run = (cwd: string, driver: string, env: Record<string, string>) =>
        execFileSync(shell.bin, [...shell.args, "-c", driver, "_", scriptPath], {
          cwd, env: cleanEnv(home, env), encoding: "utf8", timeout: 20000,
        });

      for (const locale of [{ LANG: "en_US.UTF-8" }, { LC_ALL: "C" }] as Array<Record<string, string>>) {
        const label = JSON.stringify(locale);
        it.each(FOLDERS)(`emits one clean OSC 7 for %j (${label})`, (name) => {
          const dir = join(root, name);
          mkdirSync(dir, { recursive: true });
          const out = run(dir, 'source "$1" >/dev/null; __lot_osc7', locale);
          const m = /^\x1b\]7;file:\/\/([^/]*)(\/[A-Za-z0-9/._~%-]+)\x1b\\$/.exec(out); // eslint-disable-line no-control-regex -- the pattern is the control characters
          expect(m, JSON.stringify(out)).not.toBeNull();
          const toks = oscTokens(out);
          expect(toks.other).toBe("");
          expect(toks.payloads).toHaveLength(1);
          expect(toks.payloads[0]).not.toMatch(/[\x00-\x1f\x7f-\x9f]/); // eslint-disable-line no-control-regex -- the pattern is the control characters
          expect(parseOsc7(`file://${m?.[1]}${m?.[2]}`)).toBe(realpathSync(dir));
          expect(m?.[2]).toBe(expectedEncoding(realpathSync(dir))); // byte for byte, upper-case hex, nothing over-encoded
        });
      }

      it("encodes a nested path of several folders with spaces", () => {
        const dir = join(root, "n1 a", "n2 b", "n3 \u00e9");
        mkdirSync(dir, { recursive: true });
        const out = run(dir, 'source "$1" >/dev/null; __lot_osc7', { LANG: "en_US.UTF-8" });
        const m = /^\x1b\]7;file:\/\/([^/]*)(\/[A-Za-z0-9/._~%-]+)\x1b\\$/.exec(out); // eslint-disable-line no-control-regex -- the pattern is the control characters
        expect(m?.[2]).toBe(expectedEncoding(realpathSync(dir)));
      });

      it("runs under set -u", () => {
        const dir = join(root, "u b");
        mkdirSync(dir);
        const out = run(dir, 'source "$1" >/dev/null; set -u; __lot_osc7', { LANG: "en_US.UTF-8" });
        expect(oscTokens(out).payloads).toHaveLength(1);
      });

      if (shell.name === "bash") {
        it("restores LC_ALL exactly (unset, and set)", () => {
          const dir = join(root, "l c");
          mkdirSync(dir);
          const unset = run(dir, 'source "$1" >/dev/null; __lot_osc7 >/dev/null; printf %s "${LC_ALL-UNSET}"', { LANG: "en_US.UTF-8" });
          expect(unset).toBe("UNSET");
          const set = run(dir, 'source "$1" >/dev/null; __lot_osc7 >/dev/null; printf %s "${LC_ALL-UNSET}"', { LC_ALL: "en_US.UTF-8" });
          expect(set).toBe("en_US.UTF-8");
        });
        it("keeps the exit code and chains a PROMPT_COMMAND set before it", () => {
          const out = run(root, 'PROMPT_COMMAND="echo CHAINED"; source "$1" >/dev/null; false; __lot_prompt_command | cat -v; echo "$PROMPT_COMMAND"', {});
          expect(out).toContain("133;D;1");
          expect(out).toContain("__lot_prompt_command;echo CHAINED");
        });
      }
    },
  );
}
