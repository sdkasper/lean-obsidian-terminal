import { describe, it, expect } from "vitest";
import { Terminal } from "@xterm/xterm";
import { registerMode2031 } from "./mode-2031";

const ESC = "\u001b";
const BEL = "\u0007";

// Drives a real xterm parser so the test fails if the handlers are wired wrongly.
function setup(onSet?: (on: boolean) => void) {
  const terminal = new Terminal({ allowProposedApi: true });
  const state = { on: false, calls: 0 };
  const disposable = registerMode2031(terminal.parser, (on) => {
    state.on = on;
    state.calls++;
    onSet?.(on);
  });
  const send = (data: string): Promise<void> =>
    new Promise<void>((resolve) => terminal.write(data, resolve));
  return { terminal, state, disposable, send };
}

describe("registerMode2031", () => {
  it("sets the flag on CSI ? 2031 h", async () => {
    const { state, send } = setup();
    await send(`${ESC}[?2031h`);
    expect(state.on).toBe(true);
  });

  it("clears the flag on CSI ? 2031 l", async () => {
    const { state, send } = setup();
    await send(`${ESC}[?2031h`);
    await send(`${ESC}[?2031l`);
    expect(state.on).toBe(false);
  });

  it("sets the flag from a combined DECSET and still lets xterm apply the other modes", async () => {
    const { terminal, state, send } = setup();
    await send(`${ESC}[?2004;2031h`);
    expect(state.on).toBe(true);
    expect(terminal.modes.bracketedPasteMode).toBe(true);
  });

  it("ignores other private modes", async () => {
    const { terminal, state, send } = setup();
    await send(`${ESC}[?25l${ESC}[?25h${ESC}[?2004h`);
    expect(state.calls).toBe(0);
    expect(terminal.modes.bracketedPasteMode).toBe(true);
  });

  it("clears the flag at the next shell prompt (OSC 133 A) after a killed program", async () => {
    const { state, send } = setup();
    await send(`${ESC}[?2031h`);
    await send(`${ESC}]133;A${BEL}`);
    expect(state.on).toBe(false);
  });

  it("leaves the flag alone on other OSC 133 marks", async () => {
    const { state, send } = setup();
    await send(`${ESC}[?2031h`);
    await send(`${ESC}]133;B${BEL}${ESC}]133;C${BEL}${ESC}]133;D;0${BEL}`);
    expect(state.on).toBe(true);
  });

  it("clears the flag on a full reset (RIS) and xterm still resets", async () => {
    const { terminal, state, send } = setup();
    await send(`${ESC}[?2031h${ESC}[?2004h`);
    await send(`${ESC}c`);
    expect(state.on).toBe(false);
    expect(terminal.modes.bracketedPasteMode).toBe(false);
  });

  it("clears the flag on a soft reset (DECSTR)", async () => {
    const { state, send } = setup();
    await send(`${ESC}[?2031h`);
    await send(`${ESC}[!p`);
    expect(state.on).toBe(false);
  });

  it("keeps parsing when the callback throws", async () => {
    const { terminal, send } = setup(() => {
      throw new Error("boom");
    });
    await send(`${ESC}[?2031;2004h`);
    expect(terminal.modes.bracketedPasteMode).toBe(true);
  });

  it("stops tracking after dispose", async () => {
    const { state, disposable, send } = setup();
    disposable.dispose();
    await send(`${ESC}[?2031h`);
    expect(state.calls).toBe(0);
  });
});
