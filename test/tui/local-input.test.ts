import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { editLocally, localEditorCommand } from '../../src/tui/local-input.js';

test("the external editor command follows Pi's order: externalEditor setting, $VISUAL, $EDITOR, nano", async t => {
  const agentDir = await mkdtemp(join(tmpdir(), 'pi-remote-agent-'));
  t.after(() => rm(agentDir, { recursive: true, force: true }));
  assert.equal(await localEditorCommand(agentDir, { VISUAL: 'vis', EDITOR: 'ed' }), 'vis');
  assert.equal(await localEditorCommand(agentDir, { EDITOR: 'ed' }), 'ed');
  assert.equal(await localEditorCommand(agentDir, {}), 'nano');
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ externalEditor: '  ' }));
  assert.equal(await localEditorCommand(agentDir, { VISUAL: 'vis' }), 'vis', 'a blank setting is ignored');
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ externalEditor: 'code --wait' }));
  assert.equal(await localEditorCommand(agentDir, { VISUAL: 'vis' }), 'code --wait');
});

test('the local editor edits prompt.md and returns the text as Pi does', async () => {
  // The "editor" checks the file name and content, then writes a byte order mark and a final line break.
  const script = `node -e "const f=process.argv[1];const fs=require('fs');if(!f.endsWith('prompt.md')||fs.readFileSync(f,'utf8')!=='draft')process.exit(3);fs.writeFileSync(f,'\\\\uFEFFedited\\\\n\\\\n')"`;
  assert.equal(await editLocally('draft', script), 'edited\n');
  await assert.rejects(editLocally('other', script), /exited 3/);
});
