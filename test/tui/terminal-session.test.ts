import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Terminal } from '@earendil-works/pi-tui';
import type { RemoteConnection, RemoteEvent, SlotInfo } from '../../src/protocol/types.js';
import type { TerminalAnswers } from '../../src/protocol/pi-extension.js';
import { runTerminalSession } from '../../src/tui/terminal-session.js';

const DARK = 'rgb:1616/1616/1616', LIGHT = 'rgb:f5f5/f5f5/f5f5';

/** A terminal that answers color queries with its current background, like Ghostty or kitty. */
class ColorTerminal implements Terminal {
  columns = 80; rows = 24; kittyProtocolActive = true;
  background = DARK;
  writes: string[] = [];
  onInput: (data: string) => void = () => {};
  start(onInput: (data: string) => void) { this.onInput = onInput; } stop() {} async drainInput() {}
  write(data: string) {
    this.writes.push(data);
    if (data.includes('\x1b]11;?')) {
      setImmediate(() => {
        this.onInput(`\x1b]10;${this.background === DARK ? LIGHT : DARK}\x07`);
        this.onInput(`\x1b]11;${this.background}\x07`);
        this.onInput('\x1b[?62;22c');
      });
    }
  }
  moveBy() {} hideCursor() {} showCursor() {} clearLine() {} clearFromCursor() {} clearScreen() {}
  setTitle() {} setProgress() {} setProgramStatus() {}
}

const slot: SlotInfo = { id: 'slot-1', number: 1, cwd: '/', createdAt: new Date(0).toISOString(), status: 'running' };

/** Records requests; `exit()` stops the slot so the session returns. */
function fakeConnection() {
  const requests: { method: string; params: { answers?: TerminalAnswers } }[] = [];
  const listeners = new Set<(event: RemoteEvent) => void>();
  const connection = {
    async request(method: string, params: { answers?: TerminalAnswers }) {
      requests.push({ method, params });
      return method === 'attach' ? { slot, messages: [], seq: 0 } : {};
    },
    onEvent(listener: (event: RemoteEvent) => void) { listeners.add(listener); return () => listeners.delete(listener); },
    onDisconnect() { return () => {}; },
    close() {},
  } as unknown as RemoteConnection;
  const exit = () => { for (const listener of listeners) listener({ slotId: slot.id, seq: 1, event: { type: 'remote_slot_exit' } } as RemoteEvent); };
  return { connection, requests, exit };
}

const until = async (check: () => boolean, label: string) => {
  for (const deadline = Date.now() + 5000; !check();) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

test('a light/dark switch in the terminal reaches Pi without reattaching', async t => {
  const agentDir = mkdtempSync(join(tmpdir(), 'pi-remote-scheme-'));
  const previousDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const write = process.stdout.write;
  process.stdout.write = (() => true) as typeof process.stdout.write;
  t.after(() => {
    process.stdout.write = write;
    if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previousDir;
    rmSync(agentDir, { recursive: true, force: true });
  });

  const terminal = new ColorTerminal();
  const { connection, requests, exit } = fakeConnection();
  const done = runTerminalSession(connection, slot, { terminal, theme: 'light/dark', presentationConfig: join(agentDir, 'none.json') });
  await until(() => requests.some(request => request.method === 'attach'), 'attach');
  assert.deepEqual(requests[0]!.params.answers?.background, { r: 0x16, g: 0x16, b: 0x16 });
  await until(() => terminal.writes.some(data => data.includes('\x1b[?2031h')), 'switch reports turned on');

  // The system switches to light: the terminal changes its colors and reports the switch.
  terminal.background = LIGHT;
  terminal.onInput('\x1b[?997;2n');
  await until(() => requests.some(request => request.method === 'resize'), 'the new colors sent to Pi');
  const resize = requests.find(request => request.method === 'resize')!;
  assert.deepEqual(resize.params.answers?.background, { r: 0xf5, g: 0xf5, b: 0xf5 });
  assert.deepEqual(resize.params.answers?.foreground, { r: 0x16, g: 0x16, b: 0x16 });

  exit();
  await done;
});
