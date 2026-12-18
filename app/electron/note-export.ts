import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { NoteDetail, RichNode } from './shared.js';

// Storage retains images for undo. Exports should only include visible images
// and the ordinary attachments listed separately below the note.
export function exportAttachments({ note, attachments }: NoteDetail) {
  const referenced = new Set<string>();
  function visit(node: RichNode) {
    if (node.type === 'image') referenced.add(String(node.attrs?.assetId));
    else for (const child of node.content ?? []) visit(child);
  }
  visit(note.document);
  return attachments.filter(a => a.kind === 'file' || referenced.has(a.id));
}

// Stage beside the destination so publishing is a single same-volume rename.
// Never clean up the requested path: it may already belong to the user.
export async function writeNoteExport(base: string, write: (stage: string, finalFolder: string) => Promise<unknown>) {
  for (let i = 1; i <= 1000; i++) {
    const folder = i === 1 ? base : `${base} (${i})`;
    try {
      await fs.lstat(folder);
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    // Keep staging shorter than the final folder. Windows mkdtemp can reject
    // long prefixes before the Word filename budget is checked.
    const stage = path.join(path.dirname(base), '.ssj-' + randomBytes(8).toString('hex'));
    await fs.mkdir(stage);
    let published = false;
    try {
      // A collision suffix changes the space left for the Word filename.
      await write(stage, folder);
      try {
        await fs.rename(stage, folder);
        published = true;
        return folder;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    } finally {
      if (!published) {
        try {
          await fs.rm(stage, { recursive: true, force: true, maxRetries: 3 });
        } catch (error) {
          throw new Error(`导出失败，临时文件未能清理，请检查并删除：${stage}`, { cause: error });
        }
      }
    }
  }
  throw new Error('导出目录重名，请重新选择位置');
}
