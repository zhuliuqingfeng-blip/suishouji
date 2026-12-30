import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { openPromise } from 'yauzl';
import { ZipFile } from 'yazl';
import { appRoot, testRoot } from '../scripts/paths.mjs';
import { Store } from '../electron/store.js';
import { exportNativeNote, importNativeNote, nativeNoteFilename } from '../electron/note-transfer.js';
import { applyRestore, createBackup, validateBackup } from '../electron/archive.js';

const yes = async () => true;
async function fixture(t: TestContext) {
  await fs.mkdir(testRoot, { recursive: true });
  const root = await fs.mkdtemp(path.join(testRoot, 'ssj-'));
  const store = new Store(path.join(root, 'data'));
  t.after(async () => { store.close(); await fs.rm(root, { recursive: true, force: true }); });
  const { note } = store.create();
  const source = path.join(root, '设计 [第一版] （终稿）.txt');
  await fs.writeFile(source, '版本一');
  const first = store.addFile(note.id, source);
  const image = store.addFile(note.id, path.join(appRoot, 'assets', 'icon.png'));
  await fs.writeFile(source, '版本二');
  const second = store.addFile(note.id, source);
  await fs.writeFile(source, '');
  store.addFile(note.id, source);
  await fs.unlink(source);
  const removed = store.addImage(note.id, Buffer.from('removed image'), 'image/png');
  const list = (start: number) => ({
    type: 'orderedList', attrs: { start, continuePrevious: start > 1 },
    content: [{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: '条目' }] }] }],
  });
  store.save({ ...note, title: '随记 / 计划', tags: ['中文', 'A B'], document: { type: 'doc', content: [
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '标题' }] },
    { type: 'paragraph', content: [
      { type: 'text', text: '加粗斜体', marks: [{ type: 'bold' }, { type: 'italic' }] },
      { type: 'hardBreak' }, { type: 'text', text: '网页', marks: [{ type: 'link', attrs: { href: 'https://example.com' } }] },
    ] },
    list(1), { type: 'image', attrs: { assetId: image.id, width: 280, alt: '图示' } }, list(2),
    { type: 'blockquote', content: [{ type: 'image', attrs: { assetId: image.id, width: 800 } }] }
  ] } });
  store.pin(note.id, true);
  const other = store.create();
  store.save({ ...other.note, title: '不应进入手记包' });
  store.trash(other.note.id);
  const file = path.join(root, '手记.ssj');
  return { root, file, store, original: store.get(note.id), other: store.get(other.note.id), first, second, image, removed };
}

async function contents(file: string) {
  const zip = await openPromise(file);
  const parts: [string, Buffer][] = [];
  for await (const entry of zip.eachEntry()) {
    const chunks = [];
    for await (const chunk of await zip.openReadStreamPromise(entry)) chunks.push(chunk);
    parts.push([entry.fileName, Buffer.concat(chunks)]);
  }
  return parts;
}
async function pack(file: string, entries: [string, Buffer][]) {
  const zip = new ZipFile();
  for (const [key, value] of entries) zip.addBuffer(value, key, { compress: false });
  zip.end();
  const chunks = [];
  for await (const chunk of zip.outputStream) chunks.push(Buffer.from(chunk));
  await fs.writeFile(file, Buffer.concat(chunks));
}

test('单条往返保留排版、接续编号、重复引用图片、同名和空附件，只包含当前手记', async t => {
  const { root, file, store, original, other, image, removed } = await fixture(t);
  assert.equal(nativeNoteFilename(original.note), '随手记-随记 _ 计划.ssj');
  assert.deepEqual(await exportNativeNote(store, original.note.id, path.join(root, '手记')), { name: '手记.ssj', renamed: false });
  const parts = await contents(file);
  assert.deepEqual(parts.map(p => p[0]), ['note.json', 'assets/0', 'assets/1', 'assets/2', 'assets/3']);
  const metadata = parts[0][1].toString();
  for (const value of [original.note.id, image.id, removed.id, other.note.title, 'app-asset://', 'relativePath']) {
    assert.equal(metadata.includes(value), false);
  }
  const copy = await importNativeNote(store, file, async preview => {
    assert.deepEqual(preview, { title: original.note.title, tags: 2, images: 1, files: 3 });
    return true;
  });
  assert.ok(copy);
  assert.notEqual(copy.note.id, original.note.id);
  assert.equal(copy.note.title, original.note.title);
  assert.equal(copy.note.pinned, false);
  assert.equal(copy.note.plainText, original.note.plainText);
  assert.deepEqual(copy.note.tags, original.note.tags);
  assert.equal(copy.attachments.length, 4);
  const copyImage = copy.attachments[1];
  assert.deepEqual(copy.note.document, JSON.parse(JSON.stringify(original.note.document).replaceAll(image.id, copyImage.id)));
  for (const [i, asset] of copy.attachments.entries()) {
    assert.equal(asset.noteId, copy.note.id);
    assert.notEqual(asset.id, original.attachments[i].id);
    assert.equal(asset.name, original.attachments[i].name);
    assert.deepEqual(await fs.readFile(store.assetPath(asset)), await fs.readFile(store.assetPath(original.attachments[i])));
  }
  const repeated = await importNativeNote(store, file, yes);
  assert.ok(repeated && repeated.note.id !== copy.note.id);
  await fs.unlink(file);
  store.save({ ...copy.note, title: '导入后继续写' });
  assert.equal(store.get(copy.note.id).note.title, '导入后继续写');
  store.trash(copy.note.id);
  store.remove(copy.note.id);
  assert.deepEqual(store.get(original.note.id), original);
  assert.deepEqual(store.get(other.note.id), other);
  assert.deepEqual(await fs.readFile(store.assetPath(repeated.attachments[1])), parts[2][1]);
});

test('换库导入不依赖原文件，可重启、备份并恢复', async t => {
  const { store, original, root, file } = await fixture(t);
  await exportNativeNote(store, original.note.id, file);
  const library = path.join(root, 'other');
  const target = new Store(library);
  let imported;
  try { imported = await importNativeNote(target, file, yes); } finally { target.close(); }
  assert.ok(imported);
  await fs.unlink(file);
  const next = new Store(library);
  const backup = path.join(root, 'backup.zip');
  try {
    assert.deepEqual(next.get(imported.note.id), imported);
    await createBackup(next, backup);
  } finally { next.close(); }
  const checked = await validateBackup(backup);
  const restored = new Store(path.join(root, 'restored'));
  try {
    assert.equal(checked.count, 1);
    applyRestore(restored, checked.stage);
    assert.deepEqual(restored.get(imported.note.id), imported);
    for (const [i, asset] of imported.attachments.entries()) {
      assert.deepEqual(await fs.readFile(restored.assetPath(asset)), await fs.readFile(store.assetPath(original.attachments[i])));
    }
  } finally { restored.close(); await fs.rm(checked.stage, { force: true, recursive: true }); }
});

test('取消导入、同名导出和数据目录保护不会改变已有文件，原图丢失时不生成残包', async t => {
  const { store, original, root, file, image } = await fixture(t);
  await fs.writeFile(file, '已有文件');
  const result = await exportNativeNote(store, original.note.id, file);
  assert.deepEqual(result, { name: '手记 (2).ssj', renamed: true });
  assert.equal(await fs.readFile(file, 'utf8'), '已有文件');
  assert.equal(await importNativeNote(store, path.join(root, result.name), async () => false), null);
  await assert.rejects(exportNativeNote(store, original.note.id, path.join(store.root, '错误.ssj')), /数据目录/);
  assert.deepEqual(store.get(original.note.id), original);
  assert.equal(store.overview().active, 1);
  await fs.unlink(store.assetPath(image));
  await assert.rejects(exportNativeNote(store, original.note.id, file), /完整/);
  assert.equal((await fs.readdir(root)).filter(f => f.endsWith('.ssj')).length, 2);
});

test('非法路径、重复项目、缺件、错误引用或文件内容被替换，均不写入半条手记', async t => {
  const { store, original, file, root } = await fixture(t);
  await exportNativeNote(store, original.note.id, file);
  const parts = await contents(file);
  const target = path.join(root, '坏文件.ssj');
  const before = await fs.readdir(path.join(store.root, 'attachments'));
  async function fail(entries: [string, Buffer][]) {
    await pack(target, entries);
    await assert.rejects(importNativeNote(store, target, yes));
    assert.deepEqual(await fs.readdir(path.join(store.root, 'attachments')), before);
    assert.deepEqual(store.get(original.note.id), original);
    assert.equal(store.overview().active, 1);
  }
  await fail(parts.slice(0, -1));
  await fail([...parts.slice(0, -1), parts[1]]);
  await fail([parts[0], parts[1], parts[2], [parts[3][0], Buffer.from('被替换')], parts[4]]);
  await fail([parts[0], ['notes.sqlite', parts[1][1]], ...parts.slice(2)]);
  for (const patch of [
    { version: 999 }, { format: 'suishouji-backup' }, { tags: [123] },
    { document: { type: 'doc', content: [{ type: 'image', attrs: { assetId: original.attachments[0].id } }] } },
    { document: { type: 'doc', content: [{ type: 'text', text: '错误层级' }, { type: 'image', attrs: { assetId: '1' } }] } },
  ]) {
    const m = { ...JSON.parse(parts[0][1].toString()), ...patch };
    await fail([['note.json', Buffer.from(JSON.stringify(m))], ...parts.slice(1)]);
  }
  const manifest = JSON.parse(parts[0][1].toString());
  manifest.assets[0].name = '..\\escape.txt';
  await fail([['note.json', Buffer.from(JSON.stringify(manifest))], ...parts.slice(1)]);
  const bytes = await fs.readFile(file);
  bytes[bytes.indexOf(Buffer.from('版本一'))] ^= 1;
  await fs.writeFile(target, bytes);
  await assert.rejects(importNativeNote(store, target, yes), /校验失败/);
  await fs.writeFile(target, bytes.subarray(0, 40));
  await assert.rejects(importNativeNote(store, target, yes));
  assert.deepEqual(await fs.readdir(path.join(store.root, 'attachments')), before);
});

test('数据库写入中断会回滚新手记和新文件', async t => {
  const { store, original, file } = await fixture(t);
  await exportNativeNote(store, original.note.id, file);
  const before = await fs.readdir(path.join(store.root, 'attachments'));
  store.db.exec("CREATE TRIGGER fail_import BEFORE INSERT ON attachments BEGIN SELECT RAISE(ABORT,'test'); END");
  await assert.rejects(importNativeNote(store, file, yes), /未能写入/);
  assert.equal(store.overview().active, 1);
  assert.deepEqual(store.get(original.note.id), original);
  assert.deepEqual(await fs.readdir(path.join(store.root, 'attachments')), before);
});

test('无标题、无附件的手记可以独立往返', async t => {
  const { store, file } = await fixture(t);
  const { note } = store.create();
  store.save({ ...note, document: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '只有一行' }] }] } });
  assert.equal(nativeNoteFilename(store.get(note.id).note), '随手记-只有一行.ssj');
  await exportNativeNote(store, note.id, file);
  const result = await importNativeNote(store, file, yes);
  assert.equal(result?.note.title, '');
  assert.equal(result?.note.plainText, '只有一行');
  assert.deepEqual(result?.attachments, []);
});
