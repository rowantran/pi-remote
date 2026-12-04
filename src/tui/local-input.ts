import { getNativeClipboard, type NativeClipboard } from '@earendil-works/pi-tui';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { readAttachment, imageMimeType } from '../protocol/attachments.js';
import { MAX_IMAGE_BYTES, type Attachment } from '../protocol/files.js';
import { shellQuote } from '../protocol/shell.js';
import { defaultAgentDir } from './local-theme.js';

/** Invoked only by an explicit local paste action. Never reads the clipboard on startup. */
export async function readLocalClipboard(clipboard: NativeClipboard | undefined = getNativeClipboard()): Promise<{attachments:Attachment[];text?:string}> {
  const paths = await clipboard?.getFilePaths?.();
  if (paths?.length) {
    if (paths.length > 8) throw new Error('At most eight clipboard files may be attached');
    return {attachments: await Promise.all(paths.map(path => readAttachment({path,cwd:process.cwd()})))};
  }
  let image = await clipboard?.getImage();
  if (image === undefined && process.platform === 'linux') {
    // Query only the current display protocol: do not fall back to stale X11 contents
    // when Wayland explicitly reports an empty clipboard.
    const command = process.env.WAYLAND_DISPLAY ? 'wl-paste' : 'xclip';
    const args = process.env.WAYLAND_DISPLAY ? ['--type','image/png','--no-newline'] : ['-selection','clipboard','-t','image/png','-o'];
    try { image = (await promisify(execFile)(command,args,{encoding:'buffer',timeout:2000,maxBuffer:MAX_IMAGE_BYTES})).stdout; }
    catch { image = null; }
  }
  if (image?.length) {
    if (image.length > MAX_IMAGE_BYTES) throw new Error('Clipboard image exceeds 8 MiB');
    const bytes = Buffer.from(image);
    const mimeType = imageMimeType(bytes);
    if (!mimeType) throw new Error('Clipboard image format is unsupported; save it as PNG or JPEG and use /attach');
    return {attachments:[{path:'clipboard image',image:{type:'image',mimeType,data:bytes.toString('base64')}}]};
  }
  const text = await clipboard?.getText();
  if (typeof text === 'string') return {attachments:[],text};
  throw new Error('No supported clipboard image/files/text. Use /attach LOCAL_PATH.');
}

/**
 * The external editor command Pi would use on this machine (Pi's getExternalEditorCommand):
 * Pi's `externalEditor` setting, then $VISUAL, then $EDITOR, then nano.
 */
export async function localEditorCommand(agentDir = defaultAgentDir(), env: NodeJS.ProcessEnv = process.env): Promise<string> {
  let configured: unknown;
  try { configured = JSON.parse(await readFile(join(agentDir, 'settings.json'), 'utf8'))?.externalEditor; }
  catch { /* No readable settings: use the environment. */ }
  if (typeof configured === 'string' && configured.trim()) return configured;
  return env.VISUAL || env.EDITOR || 'nano';
}

/**
 * Edits `text` in the user's own local editor command, like Pi's external editor: the file is
 * prompt.md, and the result has no byte order mark and no final line break. Remote strings
 * never become shell code.
 */
export async function editLocally(text: string, command?: string): Promise<string> {
  command ??= await localEditorCommand();
  const directory = await mkdtemp(join(tmpdir(),'pi-remote-editor-'));
  const path = join(directory,'prompt.md');
  try {
    await writeFile(path,text,{mode:0o600});
    await new Promise<void>((resolve,reject)=>{
      const child=spawn(`${command} ${shellQuote(path)}`,{shell:true,stdio:'inherit'});
      child.once('error',reject);
      child.once('exit',code=>code===0?resolve():reject(new Error(`External editor exited ${code}; original draft retained`)));
    });
    return (await readFile(path,'utf8')).replace(/^\uFEFF/,'').replace(/\n$/,'');
  } finally {await rm(directory,{recursive:true,force:true});}
}
