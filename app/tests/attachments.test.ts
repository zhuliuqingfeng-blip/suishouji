import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { prepareAttachmentForOpen, pruneOpenAttachmentCopies } from '../electron/attachment-files.js';
import { attachmentExtension } from '../electron/attachment-name.js';
import { testRoot } from '../scripts/paths.mjs';

test('附件类型取最后一段扩展名，隐藏文件与末尾点号不显示扩展名', () => {
  assert.equal(attachmentExtension('报告..pdf'), 'pdf');
  assert.equal(attachmentExtension('archive.tar.GZ'), 'GZ');
  assert.equal(attachmentExtension('.env.local'), 'local');
  assert.equal(attachmentExtension('.env'), '');
  assert.equal(attachmentExtension('报告.'), '');
  assert.equal(attachmentExtension('README'), '');
});

test('只清理过期附件副本，保留新文件、最近修改的副本与外部目录', async t => {
  await fs.mkdir(testRoot, { recursive: true });
  const root = await fs.mkdtemp(path.join(testRoot, 'attachment-cleanup-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const source = path.join(root, '报告..pdf');
  await fs.writeFile(source, '原始附件');
  const expired = await prepareAttachmentForOpen(source, path.basename(source), root);
  const edited = await prepareAttachmentForOpen(source, path.basename(source), root);
  const cache = path.dirname(path.dirname(expired));
  const sidecar = path.join(path.dirname(expired), '报告.pdf.bak');
  await fs.writeFile(sidecar, '外部程序生成的备份');
  const otherFolder = path.join(cache, 'unrelated');
  await fs.mkdir(otherFolder);
  const dayMs = 24 * 60 * 60 * 1000;
  const now = Date.now();
  await pruneOpenAttachmentCopies(root, now);
  assert.equal(await fs.readFile(expired, 'utf8'), '原始附件');

  const editedAt = new Date(now + 2 * dayMs);
  await fs.utimes(edited, editedAt, editedAt);
  await pruneOpenAttachmentCopies(root, now + 8 * dayMs);
  await assert.rejects(fs.access(path.dirname(expired)), { code: 'ENOENT' });
  assert.equal(await fs.readFile(edited, 'utf8'), '原始附件');
  assert.equal(await fs.readFile(source, 'utf8'), '原始附件');
  assert.ok((await fs.stat(otherFolder)).isDirectory());

  await t.test('保留指向缓存外的目录链接', async linkTest => {
    const outside = path.join(root, 'outside');
    await fs.mkdir(outside);
    const outsideFile = path.join(outside, '保留.txt');
    await fs.writeFile(outsideFile, '保留');
    const junction = path.join(cache, 'file-out123');
    try { await fs.symlink(outside, junction, 'junction'); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EPERM' && code !== 'EACCES') throw error;
      linkTest.skip('当前环境无法创建目录链接');
      return;
    }
    await pruneOpenAttachmentCopies(root, now + 8 * dayMs);
    assert.equal(await fs.readFile(outsideFile, 'utf8'), '保留');
    assert.ok((await fs.lstat(junction)).isSymbolicLink());
  });
});
