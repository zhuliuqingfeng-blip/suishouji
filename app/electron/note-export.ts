import fs from 'node:fs/promises';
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
export async function writeNoteExport(base: string, write: (folder: string) => Promise<unknown>) {
  const stage = await fs.mkdtemp(path.join(path.dirname(base), '.suishouji-export-'));
  try {
    await write(stage);
    for (let i = 1; i <= 1000; i++) {
      const folder = i === 1 ? base : `${base} (${i})`;
      try {
        await fs.lstat(folder);
        continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      try {
        await fs.rename(stage, folder);
        return folder;
      } catch (error) {
        if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      }
    }
    throw new Error('导出目录重名，请重新选择位置');
  } catch (error) {
    try {
      await fs.rm(stage, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      throw new Error(`导出失败，临时文件未能清理，请检查并删除：${stage}`, { cause: error });
    }
    throw error;
  }
}
