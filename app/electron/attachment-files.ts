import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { attachmentDisplayName } from './attachment-name.js';
import type { Attachment } from './shared.js';

const invalidFilename = /[<>:"/\\|?*\u0000-\u001f]/;
const reservedFilename = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;
const openAttachmentCacheName = 'suishouji-open-attachments';
const openAttachmentFolderPrefix = 'file-';
const openAttachmentRetentionMs = 7 * 24 * 60 * 60 * 1000;
const excelExtension = /\.(xls|xlsx|xlsm|xlsb|xlt|xltx|xltm|xla|xlam|xlw|csv|tsv)$/i;
const excelPathLimit = 218;

export class ExcelAttachmentPathError extends Error {
  constructor() {
    super('临时文件夹的路径不符合 Excel 要求。请先将附件另存到较短且不含方括号的路径，再用 Excel 打开。');
  }
}

export function attachmentFilename(attachment: Attachment): string {
  // Imported metadata may come from a platform with different filename rules.
  const name = attachmentDisplayName(attachment).replace(new RegExp(invalidFilename.source, 'g'), '_').replace(/[ .]+$/, '');
  if (!name) return '未命名附件';
  return reservedFilename.test(name) ? `_${name}` : name;
}

function openCopyPath(folder: string, name: string) {
  const { name: stem, ext } = path.parse(name);
  if (!excelExtension.test(ext)) return path.join(folder, name);
  // Excel's limit includes the full directory path and the extension.
  const stemLimit = excelPathLimit - path.join(folder, ext).length;
  if (stemLimit < 1 || /[\[\]]/.test(folder)) throw new ExcelAttachmentPathError();
  const safeStem = stem.replace(/[\[\]]/g, '_').slice(0, stemLimit)
    .replace(/[\uD800-\uDBFF]$/, '').replace(/[ .]+$/, '');
  const basename = safeStem && !reservedFilename.test(safeStem + ext) ? safeStem : '表';
  return path.join(folder, basename + ext);
}

export async function prepareAttachmentForOpen(source: string, name: string, tempRoot: string) {
  const cache = path.resolve(tempRoot, openAttachmentCacheName);
  await fs.mkdir(cache, { recursive: true });
  if (!(await fs.lstat(cache)).isDirectory()) throw new Error('临时附件位置无效');
  const folder = await fs.mkdtemp(path.join(cache, openAttachmentFolderPrefix));
  try {
    const copy = openCopyPath(folder, name);
    await fs.copyFile(source, copy, constants.COPYFILE_EXCL);
    return copy;
  } catch (error) {
    await fs.rmdir(folder).catch(() => undefined);
    throw error;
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
    const folder = path.join(cache, entry.name);
    try {
      const folderInfo = await fs.lstat(folder);
      if (!folderInfo.isDirectory() || Math.max(folderInfo.birthtimeMs, folderInfo.mtimeMs) > cutoff) continue;
      const files = (await fs.readdir(folder)).map(name => path.join(folder, name));
      const stats = await Promise.all(files.map(file => fs.lstat(file)));
      if (stats.some(info => !info.isFile() || Math.max(info.mtimeMs, info.ctimeMs) > cutoff)) continue;
      for (const file of files) await fs.unlink(file);
      await fs.rmdir(folder);
    } catch {
      // Windows may lock an open copy. Leave it for the next cleanup.
    }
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
