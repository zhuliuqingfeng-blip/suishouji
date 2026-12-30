import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';
import { openPromise, type Entry, type ZipFile } from 'yauzl';
import { zipFiles } from './archive.js';
import { saveAttachmentCopy } from './attachment-files.js';
import { attachmentDisplayName } from './attachment-name.js';
import { exportAttachments } from './note-export.js';
import { displayTitle, newAsset, normalizeDocument, plainText, sha256, type Store } from './store.js';
import type { Attachment, Note, NoteInput, RichNode } from './shared.js';

// SSJ v1 is a single, uncompressed ZIP. Its first entry describes one note.
// Both image references and archive entry names use zero-based slots, never
// physical paths, database IDs or user-controlled names.
const format = 'suishouji-note';
const maxAssets = 10_000;
const maxManifest = 40 * 1024 * 1024;
type FileInfo = Pick<Attachment, 'name' | 'size' | 'kind'> & { sha256: string };
interface Manifest extends Omit<NoteInput, 'id'> {
  format: typeof format;
  version: 1;
  assets: FileInfo[];
}
export interface NotePreview { title: string; images: number; files: number; tags: number }
class PackageError extends Error {}
function check(ok: unknown, message = '手记文件不完整或已损坏，请重新导出后再试'): asserts ok {
  if (!ok) throw new PackageError(message);
}

export function nativeNoteFilename(note: Note) {
  const title = displayTitle(note).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .slice(0, 80).replace(/[\uD800-\uDBFF]$/, '').replace(/[ .]+$/, '');
  return '随手记-' + (title || '未命名记录') + '.ssj';
}

// Reject invalid block nesting before handing the document to the editor.
// Reuse the same mark, URL, image and numbering rules as a normal save.
function transferDocument(raw: RichNode, imageIds: Map<string, string>, exporting: boolean) {
  const doc = normalizeDocument(raw, new Set(imageIds.keys()));
  const used = new Set<string>();
  const blocks = new Set(['paragraph', 'heading', 'blockquote', 'codeBlock', 'bulletList', 'orderedList', 'horizontalRule', 'image']);
  function visit(node: RichNode) {
    const children = node.content ?? [];
    switch (node.type) {
      case 'doc': case 'blockquote': case 'listItem':
        check(children.length && children.every(child => blocks.has(child.type!)));
        if (node.type === 'listItem') check(children[0].type === 'paragraph');
        break;
      case 'bulletList': case 'orderedList':
        check(children.length && children.every(child => child.type === 'listItem'));
        break;
      case 'paragraph': case 'heading':
        check(children.every(child => child.type === 'text' || child.type === 'hardBreak'));
        break;
      case 'codeBlock':
        check(children.every(child => child.type === 'text' && !child.marks?.length));
        break;
      default:
        check(!children.length);
        if (node.type === 'text') check(node.text?.length);
        if (node.type === 'image') {
          const attrs = node.attrs!;
          const key = String(attrs.assetId);
          used.add(key);
          attrs.assetId = imageIds.get(key)!;
          if (exporting) delete attrs.src;
          else attrs.src = 'app-asset://media/' + attrs.assetId;
        }
    }
    for (const child of children) visit(child);
  }
  visit(doc);
  check(used.size === imageIds.size, '图片与手记正文不匹配');
  return doc;
}

function validateMetadata(m: Manifest) {
  check(m?.format === format, '请选择从随手记导出的 .ssj 手记文件');
  check(m.version === 1, '暂不支持这个版本的手记文件，请更新随手记后再试');
  check(typeof m.title === 'string' && m.title.length <= 300 && !m.title.includes('\0'));
  check(Array.isArray(m.tags) && m.tags.length <= 30 && m.tags.every(t =>
    typeof t === 'string' && t.length > 0 && t.length <= 30 && t.trim() === t && !t.includes('\0')));
  check(new Set(m.tags).size === m.tags.length);
  check(Array.isArray(m.assets) && m.assets.length <= maxAssets, '手记中的图片或附件数量无效');
  for (const a of m.assets) {
    check(a && typeof a.name === 'string' && a.name.length > 0 && a.name.length <= 255 &&
      !/[<>:"/\\|?*\u0000-\u001f]|[. ]$/.test(a.name), '手记中包含无效的附件名称');
    check((a.kind === 'image' || a.kind === 'file') && Number.isSafeInteger(a.size) && a.size >= 0);
    check(typeof a.sha256 === 'string' && /^[a-f0-9]{64}$/.test(a.sha256));
  }
}

export async function exportNativeNote(store: Store, id: string, requested: string) {
  const detail = store.get(id);
  const { title, tags } = detail.note;
  const assets = exportAttachments(detail);
  check(assets.length <= maxAssets, '这条手记的图片和附件超过了 10000 个');
  const slots = new Map<string, string>();
  const files = [];
  const metadata: FileInfo[] = [];
  for (const [i, asset] of assets.entries()) {
    const source = store.assetPath(asset);
    const name = attachmentDisplayName(asset);
    const info = await fs.lstat(source).catch(() => null);
    check(info?.isFile() && info.size === asset.size, '无法读取完整的「' + name + '」，请检查原件或从备份恢复');
    if (asset.kind === 'image') slots.set(asset.id, String(i));
    files.push({ source, name: 'assets/' + i });
    metadata.push({ name, kind: asset.kind, size: asset.size, sha256: await sha256(source) });
  }
  const document = transferDocument(detail.note.document, slots, true);
  const manifest: Manifest = { format, version: 1, title, tags, document, assets: metadata };
  validateMetadata(manifest);
  const bytes = Buffer.from(JSON.stringify(manifest));
  check(bytes.length <= maxManifest, '手记内容过长，请拆分后导出');
  const stage = await fs.mkdtemp(path.join(store.root, '.ssj-export-'));
  try {
    const source = path.join(stage, 'note.json'), archive = path.join(stage, 'note.ssj');
    await fs.writeFile(source, bytes, { flag: 'wx' });
    await zipFiles([{ source, name: 'note.json' }, ...files], archive, false);
    const destination = /\.ssj$/i.test(requested) ? requested : requested + '.ssj';
    return await saveAttachmentCopy(archive, destination, store.root);
  } finally {
    await fs.rm(stage, { force: true, recursive: true, maxRetries: 3 });
  }
}

function validateEntry(entry: Entry, expected: string) {
  const mode = (entry.externalFileAttributes >>> 16) & 0o170000;
  check(entry.fileName === expected && entry.fileNameRaw.equals(Buffer.from(expected)));
  check((!mode || mode === 0o100000) && !entry.isEncrypted() && entry.compressionMethod === 0);
  check(Number.isSafeInteger(entry.uncompressedSize) && entry.uncompressedSize >= 0 &&
    entry.compressedSize === entry.uncompressedSize);
}

async function readManifest(zip: ZipFile, entry: Entry) {
  validateEntry(entry, 'note.json');
  check(entry.uncompressedSize <= maxManifest);
  const chunks: Buffer[] = [];
  for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
  const bytes = Buffer.concat(chunks);
  check(bytes.length === entry.uncompressedSize && crc32(bytes) === entry.crc32);
  const metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as Manifest;
  validateMetadata(metadata);
  check(metadata.assets.length + 1 === zip.entryCount);
  const images = new Map<string, string>();
  let remaining = zip.fileSize - bytes.length;
  const assets = metadata.assets.map((a, i) => {
    // Stored entries cannot expand beyond the archive, even with forged offsets.
    remaining -= a.size;
    check(remaining >= 0);
    const asset = newAsset(a.name, a.size);
    check(asset.kind === a.kind);
    if (a.kind === 'image') images.set(String(i), asset.id);
    return asset;
  });
  const document = transferDocument(metadata.document, images, false);
  const input = { title: metadata.title, tags: metadata.tags, document };
  const title = displayTitle({ title: input.title, plainText: plainText(document) });
  const preview = { title, images: images.size, files: assets.length - images.size, tags: input.tags.length };
  return { input, assets, metadata, preview };
}

export async function importNativeNote(store: Store, file: string, confirm: (preview: NotePreview) => Promise<boolean>) {
  const written: string[] = [];
  let zip: ZipFile | undefined;
  try {
    check(/\.ssj$/i.test(file), '请选择随手记文件（.ssj）');
    zip = await openPromise(file, { strictFileNames: true, validateEntrySizes: true, autoClose: false });
    check(zip.entryCount >= 1 && zip.entryCount <= maxAssets + 1);
    let plan: Awaited<ReturnType<typeof readManifest>> | undefined;
    let index = 0;
    for await (const entry of zip.eachEntry()) {
      if (!plan) {
        plan = await readManifest(zip, entry);
        if (!await confirm(plan.preview)) return null;
        continue;
      }
      validateEntry(entry, 'assets/' + index);
      const asset = plan.assets[index], expected = plan.metadata.assets[index++];
      check(asset && entry.uncompressedSize === asset.size);
      const source = await zip.openReadStreamPromise(entry);
      const target = store.assetPath(asset);
      const hash = createHash('sha256');
      let size = 0, checksum = 0;
      const handle = await fs.open(target, 'wx').catch(error => { source.destroy(); throw error; });
      written.push(target);
      await pipeline(source, async function* (chunks) {
        for await (const chunk of chunks) {
          size += chunk.length;
          hash.update(chunk);
          checksum = crc32(chunk, checksum);
          yield chunk;
        }
      }, handle.createWriteStream());
      check(size === asset.size && checksum === entry.crc32 && hash.digest('hex') === expected.sha256,
        '「' + asset.name + '」校验失败，请重新导出这条手记');
    }
    check(plan && index === plan.assets.length);
    const result = store.insertNoteCopy(plan.input, plan.assets);
    written.length = 0;
    return result;
  } catch (error) {
    if (error instanceof PackageError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOSPC') throw new Error('磁盘空间不足，请清理后重试');
    if (code === 'EACCES' || code === 'EPERM' || code === 'ENOENT') throw new Error('无法读取手记文件或写入资料目录，请检查后重试');
    if (code?.startsWith('SQLITE') || code === 'ERR_SQLITE_ERROR') throw new Error('手记未能写入，请检查磁盘和资料目录后重试');
    throw new Error('无法导入这个 .ssj 文件，请确认文件完整且由随手记导出', { cause: error });
  } finally {
    zip?.close();
    // Only files exclusively created by this import can be removed on rollback.
    let cleanupFailed = false;
    for (const target of written) {
      try { await fs.rm(target, { force: true }); }
      catch { cleanupFailed = true; }
    }
    if (cleanupFailed) throw new Error('手记未导入，部分临时附件无法清理，请检查资料目录的权限');
  }
}
