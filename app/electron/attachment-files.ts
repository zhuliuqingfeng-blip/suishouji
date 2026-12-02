import { constants, type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { attachmentDisplayName } from './attachment-name.js';
import type { Attachment } from './shared.js';

const invalidFilename = /[<>:"/\\|?*\u0000-\u001f]/;
const reservedFilename = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const openAttachmentCacheName = 'suishouji-open-attachments';
const openAttachmentFolderPrefix = 'file-';
const openCopyRecord = '.suishouji-open-copy.json';
const openAttachmentRetentionMs = 7 * 24 * 60 * 60 * 1000;
const excelExtension = /\.(xls|xlsx|xlsm|xlsb|xlt|xltx|xltm|xla|xlam|xlw|csv|tsv)$/i;
const excelPathLimit = 218;
const shellPathLimit = 255;

export class AttachmentOpenPathError extends Error {}

export function attachmentFilename(attachment: Attachment): string {
  // Imported metadata may come from a platform with different filename rules.
  const name = attachmentDisplayName(attachment).replace(new RegExp(invalidFilename.source, 'g'), '_').replace(/[ .]+$/, '');
  if (!name) return '未命名附件';
  return reservedFilename.test(name) ? `_${name}` : name;
}

function openCopyPath(folder: string, name: string) {
  if (name.toLowerCase() === openCopyRecord) name = `_${name}`;
  const { name: stem, ext } = path.parse(name);
  const excel = excelExtension.test(ext);
  // Leave space within Windows MAX_PATH, with Excel's smaller limit taking precedence.
  const stemLimit = (excel ? excelPathLimit : shellPathLimit) - path.join(folder, ext).length - (ext ? 0 : 1);
  if (excel && (stemLimit < 1 || /[\[\]]/.test(folder))) {
    throw new AttachmentOpenPathError('临时文件夹的路径不符合 Excel 要求。请先将附件另存到较短且不含方括号的路径，再用 Excel 打开。');
  }
  if (stemLimit < 1) throw new AttachmentOpenPathError('临时文件路径过长。请先将附件另存到较短的路径，再从那里打开。');
  const compatibleStem = excel ? stem.replace(/[\[\]]/g, '_') : stem;
  const safeStem = compatibleStem.slice(0, stemLimit)
    .replace(/[\uD800-\uDBFF]$/, '').replace(/[ .]+$/, '');
  const basename = safeStem && !reservedFilename.test(safeStem + ext) ? safeStem : '件';
  return path.join(folder, basename + ext);
}

function openCopyIdentity(info: BigIntStats) {
  return [info.dev, info.ino, info.birthtimeNs, info.mtimeNs, info.ctimeNs, info.size].join(':');
}

export async function prepareAttachmentForOpen(source: string, name: string, tempRoot: string) {
  const cache = path.resolve(tempRoot, openAttachmentCacheName);
  await fs.mkdir(cache, { recursive: true });
  if (!(await fs.lstat(cache)).isDirectory()) throw new Error('临时附件位置无效');
  const folder = await fs.mkdtemp(path.join(cache, openAttachmentFolderPrefix));
  let copied: string | undefined;
  try {
    const copy = openCopyPath(folder, name);
    await fs.copyFile(source, copy, constants.COPYFILE_EXCL);
    copied = copy;
    const info = await fs.lstat(copy, { bigint: true });
    await fs.writeFile(path.join(folder, openCopyRecord), JSON.stringify({
      name: path.basename(copy), identity: openCopyIdentity(info),
    }), { flag: 'wx' });
    return copy;
  } catch (error) {
    if (copied) await fs.unlink(copied).catch(() => undefined);
    await fs.rmdir(folder).catch(() => undefined);
    throw error;
  }
}

export async function discardOpenAttachmentCopy(folder: string, cutoff = Infinity) {
  try {
    const folderInfo = await fs.lstat(folder);
    if (!folderInfo.isDirectory() || Math.max(folderInfo.birthtimeMs, folderInfo.mtimeMs) > cutoff) return;
    const recordPath = path.join(folder, openCopyRecord);
    const recordInfo = await fs.lstat(recordPath);
    if (!recordInfo.isFile() || recordInfo.size > 4096) return;
    const record = JSON.parse(await fs.readFile(recordPath, 'utf8'));
    const name = record?.name;
    if (typeof name !== 'string' || !name || invalidFilename.test(name) || /[ .]$/.test(name) || reservedFilename.test(name) || name.toLowerCase() === openCopyRecord) return;
    const copy = path.join(folder, name);
    const copyInfo = await fs.lstat(copy, { bigint: true });
    // Save As can leave new files here, and some editors replace the original directory entry on save.
    if (!copyInfo.isFile() || !copyInfo.ino || openCopyIdentity(copyInfo) !== record.identity) return;
    await fs.unlink(copy);
    await fs.unlink(recordPath);
    await fs.rmdir(folder);
  } catch {
    // A locked file or a folder with user files can remain in place.
  }
}

export async function pruneOpenAttachmentCopies(tempRoot: string, now = Date.now()) {
  const cache = path.join(tempRoot, openAttachmentCacheName);
  const cacheInfo = await fs.lstat(cache).catch(() => undefined);
  if (!cacheInfo?.isDirectory()) return;
  const cutoff = now - openAttachmentRetentionMs;
  const entries = await fs.readdir(cache, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(openAttachmentFolderPrefix) ||
        !/^[a-z0-9]{6,}$/i.test(entry.name.slice(openAttachmentFolderPrefix.length))) continue;
    await discardOpenAttachmentCopy(path.join(cache, entry.name), cutoff);
  }
}

export async function saveAttachmentCopy(source: string, requestedPath: string, dataDir: string) {
  const requested = path.parse(requestedPath);
  if (!requested.base || invalidFilename.test(requested.base) || reservedFilename.test(requested.base) || /[ .]$/.test(requested.base)) {
    throw new Error('文件名无效，请修改文件名后重试');
  }
  // Check the real destination directory so a junction cannot write into the app's data.
  const destinationDir = await fs.realpath(requested.dir);
  const relative = path.relative(await fs.realpath(dataDir), destinationDir);
  if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
    throw new Error('请选择随手记数据目录以外的位置');
  }

  for (let version = 1; version <= 1000; version++) {
    const suffix = version === 1 ? '' : ` (${version})`;
    const maxStem = 255 - requested.ext.length - suffix.length;
    if (maxStem < 1 || (version === 1 && requested.name.length > maxStem)) throw new Error('文件名太长，请缩短后重试');
    const stem = requested.name.length <= maxStem ? requested.name : requested.name.slice(0, maxStem).replace(/[\uD800-\uDBFF]$/, '');
    const name = version === 1 ? requested.base : `${stem}${suffix}${requested.ext}`;
    try {
      await fs.copyFile(source, path.join(destinationDir, name), constants.COPYFILE_EXCL);
      return { name, renamed: name !== requested.base };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
  }
  throw new Error('此处已有太多同名文件，请修改文件名后重试');
}
