import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { attachmentDisplayName } from './attachment-name.js';
import type { Attachment } from './shared.js';

const invalidFilename = /[<>:"/\\|?*\u0000-\u001f]/;
const reservedFilename = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

export function attachmentFilename(attachment: Attachment): string {
  // Imported metadata may come from a platform with different filename rules.
  const name = attachmentDisplayName(attachment).replace(new RegExp(invalidFilename.source, 'g'), '_').replace(/[ .]+$/, '');
  if (!name) return '未命名附件';
  return reservedFilename.test(name) ? `_${name}` : name;
}

export async function prepareAttachmentForOpen(source: string, name: string, tempRoot: string) {
  const folder = await fs.mkdtemp(path.join(tempRoot, 'suishouji-file-'));
  const copy = path.join(folder, name);
  try {
    await fs.copyFile(source, copy, constants.COPYFILE_EXCL);
    return copy;
  } catch (error) {
    await fs.rmdir(folder).catch(() => undefined);
    throw error;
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
