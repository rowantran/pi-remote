import assert from 'node:assert/strict';
import test from 'node:test';
import { CustomEditor } from '@earendil-works/pi-coding-agent';
import { TUI_KEYBINDINGS, type Terminal } from '@earendil-works/pi-tui';
// Pi's own check of the program status reply; not exported from the package index.
import { isProgramStatusReply } from '@earendil-works/pi-tui/dist/program-status.js';
import { PiScreen, STATUS_KEY } from '../../src/tui/pi-screen.js';
import { ForwardedProgramStatus } from '../../src/tui/program-status.js';
import { answerQueries } from '../../src/daemon/pi-terminal.js';
import { decodeBarrier, decodeClick, decodeEditorTextRequest, decodeSetText, PROGRAM_STATUS_CLEAR, type PiExtensionMessage, type EditorState } from '../../src/protocol/pi-extension.js';

class FakeTerminal implements Terminal {
  columns = 80; rows = 24; kittyProtocolActive = true;
  writes: string[] = [];
  onInput?: (data: string) => void;
  start(onInput: (data: string) => void) { this.onInput = onInput; } stop() {} async drainInput() {}
  write(data: string) { this.writes.push(data); }
  moveBy() {} hideCursor() {} showCursor() {} clearLine() {} clearFromCursor() {} clearScreen() {}
  setTitle() {} setProgress() {} setProgramStatus() {}
}

const bindings = Object.fromEntries(Object.entries(TUI_KEYBINDINGS).map(([id, definition]) => [id, definition.defaultKeys])) as Record<string, string | string[]>;
const state = (text: string, col = text.length): EditorState => ({ text, cursor: { line: 0, col } });

/** A client with Pi's default editor focused, recording what it sends to Pi. */
function setup(options: ConstructorParameters<typeof PiScreen>[2] = {}) {
  const sent: string[] = [], writes: string[] = [];
  const client = new PiScreen(new FakeTerminal(), {
    send: data => { writes.push(data); sent.push(...data.split(/(?<=\x1b\\)/)); }, resize() {},
  }, options);
  const receive = (message: PiExtensionMessage) => client.receive(message);
  receive({ type: 'editorInstalled', editor: 'default', bindings: { ...bindings, 'app.model.select': 'ctrl+l', 'app.editor.external': 'ctrl+g' } });
  receive({ type: 'frame', width: 80, layout: 'known', reset: true, editorFocused: true, dropdownRows: 0, hardwareCursor: false, sections: {
    0: { start: 0, remove: 0, insert: ['transcript'] },
    4: { start: 0, remove: 0, insert: ['── pi border ──', '', '──'] },
    6: { start: 0, remove: 0, insert: ['footer'] },
  } });
  /** Keys Pi received, without barriers, and the barrier sent after each one. */
  const keys = () => sent.map(data => {
    const index = data.indexOf('\x1b_');
    return index === -1 ? { key: data } : { key: data.slice(0, index), barrier: Number(decodeBarrier(data.slice(index))!.split(':')[1]) };
  });
  /** This client's barrier for key number `n`. */
  const barrier = (n: number) => `${decodeBarrier(sent.find(data => data.includes('\x1b_'))!.slice(sent.find(data => data.includes('\x1b_'))!.indexOf('\x1b_')))!.split(':')[0]}:${n}`;
  return { client, receive, sent, writes, keys, barrier, text: () => client.editor!.getText() };
}

const flush = () => new Promise<void>(resolve => queueMicrotask(resolve));

test('editor keys show locally at once and go to Pi with a barrier, in one write per burst', async () => {
  const { client, keys, text, writes } = setup();
  assert.equal(client.editorLocal, true);
  for (const key of 'hi') client.input(key);
  assert.equal(text(), 'hi');
  await flush();
  assert.deepEqual(keys(), [{ key: 'h', barrier: 1 }, { key: 'i', barrier: 2 }]);
  assert.equal(writes.length, 1, 'keys from one burst share one write');
  assert.equal(client.unconfirmedKeys, 2);
});

test('a matching report confirms keys without changing the local editor', async () => {
  const { client, receive, text, barrier } = setup();
  for (const key of 'abc') client.input(key);
  await flush(); receive({ type: 'editor', barrier: barrier(2), state: state('ab') });
  assert.equal(text(), 'abc');
  assert.equal(client.unconfirmedKeys, 1);
});

test('a different report takes Pi state and replays newer keys', async () => {
  const { client, receive, text, barrier } = setup();
  for (const key of 'ab') client.input(key);
  client.input('\r'); // Enter: the local editor clears, like Pi's.
  assert.equal(text(), '');
  for (const key of 'cd') client.input(key);
  // Pi did something the local editor could not know: it restored the text after Enter.
  await flush(); receive({ type: 'editor', barrier: barrier(3), state: state('restored') });
  assert.equal(text(), 'restoredcd');
  assert.equal(client.unconfirmedKeys, 2);
});

test('a report after another client\'s keys replaces local state and replays this client\'s keys', async () => {
  const { client, receive, text } = setup();
  client.input('m');
  await flush();
  receive({ type: 'editor', barrier: 'other:7', state: state('theirs') });
  assert.equal(text(), 'theirsm');
  assert.equal(client.unconfirmedKeys, 1);
});

test('a change Pi makes on its own replaces the confirmed local state', async () => {
  const { client, receive, text, barrier } = setup();
  client.input('x');
  await flush(); receive({ type: 'editor', barrier: barrier(1), state: state('x') });
  await flush(); receive({ type: 'editor', barrier: barrier(1), state: state('from an extension') });
  assert.equal(text(), 'from an extension');
});

test('app shortcuts go to Pi without changing local text', async () => {
  const { client, keys, text } = setup();
  client.input('a');
  client.input('\x0c'); // Ctrl+L: Pi opens its model picker.
  assert.equal(text(), 'a');
  await flush();
  assert.equal(keys()[1]!.key, '\x0c');
});

test("Pi's clear key empties the local editor at once, and Pi's matching report changes nothing", async () => {
  const { client, receive, keys, text, barrier } = setup();
  receive({ type: 'editorInstalled', editor: 'default', bindings: { ...bindings, 'app.clear': 'ctrl+c' } });
  for (const key of 'draft') client.input(key);
  client.input('\x03'); // Ctrl+C
  assert.equal(text(), '', 'cleared before Pi replies');
  assert.deepEqual(client.editor!.getCursor(), { line: 0, col: 0 });
  await flush();
  assert.deepEqual(keys().at(-1), { key: '\x03', barrier: 6 }, 'Pi still gets the key, so a second press can exit');
  receive({ type: 'editor', barrier: barrier(6), state: state('') });
  assert.equal(text(), '');
  assert.equal(client.unconfirmedKeys, 0);
});

test("the local clear follows the remote's binding for app.clear", async () => {
  const { client, receive, text } = setup();
  receive({ type: 'editorInstalled', editor: 'default', bindings: { ...bindings, 'app.clear': 'ctrl+x' } });
  for (const key of 'draft') client.input(key);
  client.input('\x03'); // Ctrl+C is not the clear key here.
  assert.equal(text(), 'draft');
  client.input('\x18'); // Ctrl+X
  assert.equal(text(), '');
});

test('if Pi does not clear on the clear key, its report restores the text', async () => {
  const { client, receive, text, barrier } = setup();
  receive({ type: 'editorInstalled', editor: 'default', bindings: { ...bindings, 'app.clear': 'ctrl+c' } });
  for (const key of 'ab') client.input(key);
  client.input('\x03');
  client.input('c');
  assert.equal(text(), 'c');
  // For example, a remote extension handled Ctrl+C itself.
  await flush(); receive({ type: 'editor', barrier: barrier(3), state: state('ab') });
  assert.equal(text(), 'abc');
});

test('while Pi shows its dropdown, dropdown keys wait for Pi and its rows are shown', async () => {
  const { client, receive, keys, text, barrier } = setup();
  client.input('/');
  receive({ type: 'frame', width: 80, layout: 'known', reset: false, editorFocused: true, dropdownRows: 2, hardwareCursor: false, sections: {
    4: { start: 0, remove: 3, insert: ['── pi border ──', '/', '──', '→ model', '  scoped-models'] },
  } });
  client.input('\t');
  assert.equal(text(), '/', 'Tab is not applied locally');
  await flush();
  assert.equal(keys().at(-1)!.key, '\t');
  await flush(); receive({ type: 'editor', barrier: barrier(2), state: state('/model ') });
  assert.equal(text(), '/model ');
  const lines = client.tui.render(80).join('\n');
  assert.match(lines, /→ model/);
  assert.match(lines, /── pi border ──/, "Pi's top border replaces the local one");
});

test("Ctrl+G opens Pi's editor text with large pastes filled in, not the local copy's paste marker", async () => {
  const opened: string[] = [];
  let finishEditing!: (text: string) => void;
  const { client, receive, sent, text } = setup({ editExternally: current => { opened.push(current); return new Promise(resolve => { finishEditing = resolve; }); } });
  const dictation = 'word '.repeat(250);
  for (const key of '/skill:concise-output ') client.input(key);
  client.input(`\x1b[200~${dictation}\x1b[201~`);
  assert.match(text(), /^\/skill:concise-output \[paste #1 \d+ chars\]$/, 'the local copy shows a marker, as Pi does');
  client.input('\x07'); // Ctrl+G
  await flush();
  const request = sent.map(decodeEditorTextRequest).find(id => id !== undefined);
  assert.ok(request, 'the client asks Pi for its editor text, after the keys before it');
  assert.equal(opened.length, 0, 'the editor waits for Pi');
  client.input('x');
  await flush();
  assert.ok(!sent.includes('x'), 'keys typed before the editor opens are dropped');
  receive({ type: 'editorText', request: `${request.split(':')[0]}:999`, text: 'another request' });
  receive({ type: 'editorText', request, text: `/skill:concise-output ${dictation}` });
  await flush();
  assert.deepEqual(opened, [`/skill:concise-output ${dictation}`]);
  finishEditing(`/skill:concise-output edited ${dictation}`);
  await new Promise(resolve => setTimeout(resolve, 0)); await flush();
  assert.equal(sent.map(decodeSetText).find(value => value !== undefined), `/skill:concise-output edited ${dictation}`, 'Pi gets the full text, not a marker');
  assert.equal(text(), `/skill:concise-output edited ${dictation}`);
});

test('Ctrl+G reports when Pi does not send its editor text, and leaves the prompt unchanged', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const notices: string[] = [];
  let opened = false;
  const { client, sent, text } = setup({ editExternally: async current => { opened = true; return current; }, notify: message => notices.push(message) });
  client.input('a');
  client.input('\x07');
  await flush();
  t.mock.timers.tick(5000);
  await flush();
  assert.equal(opened, false);
  assert.match(notices[0] ?? '', /did not send the editor text/);
  assert.ok(!sent.some(data => decodeSetText(data) !== undefined), 'no text replaces the prompt');
  client.input('b');
  assert.equal(text(), 'ab', 'typing works again');
});

test('pickers get raw keys and Pi rendering', async () => {
  const { client, receive, sent } = setup();
  receive({ type: 'frame', width: 80, layout: 'known', reset: false, editorFocused: false, dropdownRows: 0, hardwareCursor: false, sections: {
    4: { start: 0, remove: 3, insert: ['Select model', '→ model-a'] },
  } });
  assert.equal(client.editorLocal, false);
  client.input('\x1b[B');
  await flush();
  assert.deepEqual(sent, ['\x1b[B'], 'no barrier, no local editing');
  assert.match(client.tui.render(80).join('\n'), /→ model-a/);
});

test('an unknown layout shows all of Pi output and forwards every key', async () => {
  const { client, receive, sent } = setup();
  receive({ type: 'frame', width: 80, layout: 'unknown', reset: true, editorFocused: false, dropdownRows: 0, hardwareCursor: false, sections: {
    0: { start: 0, remove: 0, insert: ['whole screen'] },
  } });
  client.input('q');
  await flush();
  assert.deepEqual(sent, ['q']);
  assert.match(client.tui.render(80).join('\n'), /whole screen/);
});

test('an extension editor without a local copy waits for Pi; with a copy it is local', () => {
  const without = setup();
  without.receive({ type: 'editorInstalled', editor: 'extension', bindings });
  assert.equal(without.client.editorLocal, false);
  const created: string[] = [];
  const withCopy = setup({ editorFactory: (tui, theme, keybindings) => { created.push('caret'); return new CustomEditor(tui, theme, keybindings as never); } });
  withCopy.receive({ type: 'editorInstalled', editor: 'extension', bindings });
  assert.deepEqual(created, ['caret']);
  assert.equal(withCopy.client.editorLocal, true);
});

test('lines wider than the local window are cut until Pi renders at the new width', () => {
  const { client, receive } = setup();
  receive({ type: 'frame', width: 120, layout: 'known', reset: false, editorFocused: true, dropdownRows: 0, hardwareCursor: false, sections: {
    0: { start: 0, remove: 1, insert: ['x'.repeat(120)] },
  } });
  const wide = client.tui.render(80).map(line => line.replace(/\x1b\[[0-9;]*m|\x1b_[^\x07]*\x07/g, '')).filter(line => line.length > 80);
  assert.deepEqual(wide, []);
});

test('the connection banner is one screen row, even when SSH errors hold line breaks and escapes', () => {
  const { client } = setup();
  const before = client.tui.render(80);
  // SSH ends its lines with "\r\n"; a line break inside a rendered line moves later rows down.
  client.setBanner('Disconnected: SSH exited (code=255, signal=null)\nTimeout, server rowan-v2-dev not responding.\r\n\x1b[2J\x1b]0;title\x07 Reconnecting…');
  const lines = client.tui.render(80);
  assert.equal(lines.length, before.length + 1, 'the banner adds one line');
  const banner = lines.find(line => line.includes('Disconnected'))!;
  const plain = banner.replace(/\x1b\[[0-9;]*m/g, '');
  assert.match(plain, /^Disconnected: SSH exited \(code=255, signal=null\) Timeout, server rowan-v2-dev n.*…$/);
  assert.doesNotMatch(plain, /[\x00-\x1f\x7f]/, 'no line breaks or other escapes remain');
  assert.ok(lines.includes('── pi border ──'), "Pi's editor border keeps its own row");
});

test('a click on the transcript goes to Pi with the line under it; a drag selects text locally', async () => {
  const terminal = new FakeTerminal();
  const sent: string[] = [];
  const client = new PiScreen(terminal, { send: data => sent.push(...data.split(/(?<=\x1b\\)/)), resize() {} });
  client.receive({ type: 'editorInstalled', editor: 'default', bindings });
  const transcript = Array.from({ length: 40 }, (_, n) => `line ${n}`);
  client.receive({ type: 'frame', width: 80, layout: 'known', reset: true, editorFocused: true, dropdownRows: 0, hardwareCursor: false, sections: {
    0: { start: 0, remove: 0, insert: transcript },
    4: { start: 0, remove: 0, insert: ['── pi border ──', '', '──'] },
  } });
  client.start();
  client.tui.renderNow?.();
  const mouse = (x: number, y: number, release: boolean, motion = false) => terminal.onInput!(`\x1b[<${motion ? 32 : 0};${x + 1};${y + 1}${release ? 'm' : 'M'}`);
  const clicks = () => sent.map(decodeClick).filter(click => click !== undefined);

  // The transcript follows the end, so screen row 0 shows a later transcript line.
  mouse(3, 0, false); mouse(3, 0, true);
  await flush();
  assert.equal(clicks().length, 1);
  const [click] = clicks();
  assert.equal(click!.line, transcript[click!.y], 'transcript coordinates, not screen rows');
  // 24 rows minus Pi's 3 editor rows show the last 21 of the 40 transcript lines.
  assert.ok(terminal.writes.join('').includes(`\x1b[1;1H\x1b[2K${transcript[19]}`), 'row 0 shows line 19');
  assert.equal(click!.y, 19);
  assert.deepEqual({ x: click!.x, width: click!.width, button: click!.button }, { x: 3, width: 80, button: 'left' });

  // A drag is a text selection, not a click.
  sent.length = 0;
  mouse(1, 1, false); mouse(6, 1, false, true); mouse(6, 1, true);
  await flush();
  assert.deepEqual(clicks(), []);
  client.stop();
});

test('Ctrl+/ opens and closes the status panel without reaching Pi', async () => {
  let samples = 0;
  const { client, sent } = setup({ status: { lines: () => ['STATUS LINE'], sample: async () => { samples++; } } });
  assert.equal(STATUS_KEY, 'ctrl+/');
  client.input('\x1b[47;5u');
  assert.equal(client.tui.hasOverlay(), true);
  assert.equal(samples, 1);
  client.toggleStatus();
  assert.equal(client.tui.hasOverlay(), false);
  await flush();
  assert.deepEqual(sent, []);
});

test('terminal queries from Pi are answered with the client terminal values', () => {
  const answers = { kittyFlags: 7, background: { r: 0, g: 0, b: 0 }, cell: { width: 9, height: 18 } };
  assert.equal(answerQueries('\x1b[>7u\x1b[?u\x1b[c', answers), '\x1b[?7u\x1b[?62;22c');
  assert.equal(answerQueries('\x1b]11;?\x07\x1b[16t', answers), '\x1b]11;rgb:0000/0000/0000\x1b\\\x1b[6;18;9t');
  assert.equal(answerQueries('\x1b[?u', {}), '', 'no kitty answer when the client terminal does not use it');
  assert.equal(answerQueries('xx\x1b[c', answers, 5), '', 'queries already answered in the previous read');
  assert.equal(answerQueries('xx\x1b[c', answers, 3), '\x1b[?62;22c', 'a query that ends in the new data');
  // Pi takes program status support only from a reply that comes before the DA reply.
  assert.equal(answerQueries('\x1b[?u\x1b]7501;?\x1b\\\x1b[c', {}), '\x1b]7501;?\x1b\\\x1b[?62;22c', 'program status is always supported');
  assert.ok(isProgramStatusReply('\x1b]7501;?\x1b\\'));
});

test('the client clears a forwarded program status once, and not after Pi cleared it', () => {
  const status = new ForwardedProgramStatus();
  assert.equal(status.clear(), '', 'nothing forwarded');
  status.wrote('\x1b]7501;state=working:app=pi\x1b\\');
  assert.equal(status.active, true);
  assert.equal(status.clear(), PROGRAM_STATUS_CLEAR);
  assert.equal(status.clear(), '', 'cleared already');
  status.wrote('\x1b]7501;state=done:app=pi\x1b\\');
  status.wrote('\x1b]7501;app=pi:state=clear\x07');
  assert.equal(status.active, false, 'Pi cleared it');
  assert.equal(status.clear(), '');
});
