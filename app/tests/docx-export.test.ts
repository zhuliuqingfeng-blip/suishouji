import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as yauzl from 'yauzl';
import {testRoot} from '../scripts/paths.mjs';
import {Store} from '../electron/store.js';
import {exportDocx} from '../electron/docx-export.js';
import {exportHtml} from '../electron/archive.js';
import {writeNoteExport} from '../electron/note-export.js';
import {jpegInfo, orientPixels} from '../electron/jpeg-orientation.js';

const samplePng = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
// Node tests use a known pixel fixture. The Electron suite exercises Chromium's decoder.
const decodeFixture = async (bytes: Buffer) => bytes.equals(samplePng);

async function zipEntries(file:string):Promise<Map<string,Buffer>> {
  return new Promise((resolve,reject)=>yauzl.open(file,{lazyEntries:true},(error,zip)=>{
    if(error||!zip){reject(error??new Error('无法打开 DOCX'));return;}
    const entries=new Map<string,Buffer>();
    zip.on('error',reject); zip.on('end',()=>resolve(entries));
    zip.on('entry',entry=>zip.openReadStream(entry,(streamError,stream)=>{
      // Writer cannot open stored images with a trailing descriptor.
      if (entry.fileName.startsWith('word/media/') && entry.compressionMethod === 0 && (entry.generalPurposeBitFlag & 8)) {
        zip.close(); reject(new Error('图片使用了不兼容的 ZIP 存储方式')); return;
      }
      if(streamError||!stream){reject(streamError??new Error('无法读取 DOCX 条目'));return;}
      const chunks:Buffer[]=[]; stream.on('data',chunk=>chunks.push(Buffer.from(chunk))); stream.on('end',()=>{entries.set(entry.fileName,Buffer.concat(chunks));zip.readEntry();}); stream.on('error',reject);
    }));
    zip.readEntry();
  }));
}

test('单条记录 DOCX 导出包含格式正文、图片和原名附件',async()=>{
  await fs.mkdir(testRoot,{recursive:true}); const root=await fs.mkdtemp(path.join(testRoot,'docx-')); const store=new Store(path.join(root,'资料'));
  try {
    const note=store.create().note; const image=store.addImage(note.id,samplePng,'image/png');
    const source=path.join(root,'会议 记录(最终).txt'); await fs.writeFile(source,'附件内容'); const file=store.addFile(note.id,source);
    store.save({...note,title:'导出测试',tags:['工作'],document:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'正文内容',marks:[{type:'bold'}]}]},{type:'image',attrs:{assetId:image.id}},{type:'paragraph',content:[{type:'text',text:'之后的文字'}]}]}});
    const destination=path.join(root,'导出'); const docx=await exportDocx(store,destination,note.id,decodeFixture); const entries=await zipEntries(docx);
    assert.match(path.basename(docx),/^随手记-导出测试\.docx$/); assert.ok(entries.has('word/document.xml')); assert.ok(entries.has('word/media/image1.png'));
    const document=entries.get('word/document.xml')!.toString('utf8'); assert.match(document,/正文内容/); assert.match(document,/r:embed="rIdImage1"/);
    assert.match(document, /<w:b\/>/);
    assert.match(document, /正文内容[\s\S]+r:embed="rIdImage1"[\s\S]+之后的文字/);
    assert.match(entries.get('word/_rels/document.xml.rels')!.toString(), /Id="rIdImage1"[^>]*Target="media\/image1.png"/);
    assert.deepEqual(entries.get('word/media/image1.png'), await fs.readFile(store.assetPath(image)));
    assert.deepEqual(await fs.readFile(path.join(destination,'附件',file.name)),Buffer.from('附件内容'));
  } finally { store.close(); await fs.rm(root,{recursive:true,force:true}); }
});

test('系统临时目录不可用时仍可导出，已移除的图片不会被带出', async () => {
  await fs.mkdir(testRoot, {recursive:true});
  const root = await fs.mkdtemp(path.join(testRoot, 'docx-no-temp-'));
  const store = new Store(path.join(root, '资料'));
  const keys = ['TEMP', 'TMP', 'TMPDIR'];
  const original = keys.map(k => process.env[k]);
  try {
    const note = store.create().note;
    store.addImage(note.id, new Uint8Array([1,2,3]), 'image/png');
    store.save({...note, title:'标题 / 测试', document:{type:'doc', content:[
      {type:'paragraph', content:[{type:'text', text:'正文 & <内容>', marks:[{type:'link',attrs:{href:'https://example.org/?x=1&y=2'}}]}]}
    ]}});
    for (const key of keys) process.env[key] = path.join(root, '不存在', 'temp');
    const folder = path.join(root, '导出');
    const file = await exportDocx(store, folder, note.id, decodeFixture);
    const entries = await zipEntries(file);
    assert.match(entries.get('word/document.xml')!.toString(), /正文 &amp; &lt;内容&gt;/);
    assert.match(entries.get('word/_rels/document.xml.rels')!.toString(), /x=1&amp;y=2/);
    assert.deepEqual(await fs.readdir(path.join(folder, '附件')), []);
    assert.ok(![...entries.keys()].some(k => k.startsWith('word/media/')));
  } finally {
    keys.forEach((key, i) => {
      if (original[i] === undefined) delete process.env[key];
      else process.env[key] = original[i];
    });
    store.close();
    await fs.rm(root, {recursive:true,force:true});
  }
});

test('普通附件遗失时指出缺失文件，不生成假装完整的 Word 文档', async () => {
  await fs.mkdir(testRoot, {recursive:true});
  const root = await fs.mkdtemp(path.join(testRoot, 'docx-missing-'));
  const store = new Store(path.join(root, '资料'));
  try {
    const note = store.create().note;
    const original = path.join(root, '项目说明.txt');
    await fs.writeFile(original, '样本');
    store.addFile(note.id, original);
    const file = store.addFile(note.id, original);
    await fs.unlink(store.assetPath(file));
    const out = path.join(root, '导出');
    for (const write of [
      (dir: string) => exportDocx(store, dir, note.id, decodeFixture),
      (dir: string) => exportHtml(store, dir, note.id)
    ]) {
      await assert.rejects(writeNoteExport(out, write), /项目说明\.txt|ENOENT/);
      assert.deepEqual((await fs.readdir(root)).sort(), ['资料', '项目说明.txt'].sort());
    }
    assert.equal(await fs.readFile(original, 'utf8'), '样本');
  } finally {
    store.close();
    await fs.rm(root, {recursive:true,force:true});
  }
});

test('Word 失败后改用网页导出，只带出仍在正文的图片和普通附件', async () => {
  await fs.mkdir(testRoot, {recursive:true});
  const root = await fs.mkdtemp(path.join(testRoot, 'export-privacy-'));
  const store = new Store(path.join(root, '资料'));
  try {
    const note = store.create().note;
    const file = path.join(root, '说明.txt');
    await fs.writeFile(file, '附件');
    const regular = store.addFile(note.id, file);
    const removed = store.addImage(note.id, Buffer.from('敏感截图'), 'image/png');
    const visible = store.addImage(note.id, Buffer.from('无法解析'), 'image/png');
    const picture = (assetId: string) => ({type:'image', attrs:{assetId}});
    store.save({...note, document:{type:'doc', content:[picture(removed.id), picture(visible.id)]}});
    store.save({...note, document:{type:'doc', content:[{type:'blockquote', content:[picture(visible.id)]}]}});
    const base = path.join(root, '导出');
    await fs.mkdir(base);
    await fs.writeFile(path.join(base, '用户文件'), '保留');
    const before = await fs.readdir(root);
    await assert.rejects(writeNoteExport(base, dir => exportDocx(store, dir, note.id, decodeFixture)), /无法读取图片/);
    assert.deepEqual(await fs.readdir(root), before);
    for (const id of [note.id, undefined]) {
      const folder = await writeNoteExport(base, dir => exportHtml(store, dir, id));
      assert.equal(folder, base + (id ? ' (2)' : ' (3)'));
      const exported = await fs.readdir(path.join(folder, '附件'));
      assert.deepEqual(exported.sort(), [regular, visible].map(a => path.basename(a.relativePath)).sort());
      const html = await fs.readFile(path.join(folder, note.id + '.html'), 'utf8');
      assert.ok(html.includes(visible.id) && !html.includes(removed.id));
    }
    assert.equal(await fs.readFile(path.join(base, '用户文件'), 'utf8'), '保留');
    assert.equal(await fs.readFile(store.assetPath(removed), 'utf8'), '敏感截图');
  } finally {
    store.close();
    await fs.rm(root, {recursive:true,force:true});
  }
});

test('截断的 PNG 和 JPEG、数据校验损坏、像素解码失败都不会发布 DOCX', async () => {
  await fs.mkdir(testRoot, {recursive:true});
  const root = await fs.mkdtemp(path.join(testRoot, 'export-damaged-'));
  const store = new Store(path.join(root, '资料'));
  try {
    const broken = Buffer.from(samplePng);
    broken[43] ^= 1;
    const cases = [
      { bytes: samplePng.subarray(0, 45), mime: 'image/png', error: /无法读取图片/ },
      { bytes: broken, mime: 'image/png', error: /无法读取图片/ },
      { bytes: Buffer.from('ffd8ffc0000b080002000301011100ffda0008010100003f00abcd', 'hex'), mime: 'image/jpeg', error: /无法读取图片/ },
      { bytes: samplePng, mime: 'image/png', error: /无法解码图片/ }
    ];
    let calls = 0;
    for (const {bytes, mime, error} of cases) {
      const note = store.create().note;
      const image = store.addImage(note.id, bytes, mime);
      store.save({...note, document:{type:'doc', content:[{type:'image', attrs:{assetId:image.id}}]}});
      await assert.rejects(writeNoteExport(path.join(root, '导出'), (stage, folder) =>
        exportDocx(store, stage, note.id, async () => { calls++; return false; }, folder)), error);
      assert.deepEqual(await fs.readdir(root), ['资料']);
      assert.deepEqual(await fs.readFile(store.assetPath(image)), bytes);
    }
    assert.equal(calls, 1);
  } finally {
    store.close();
    await fs.rm(root, {recursive:true,force:true});
  }
});

test('Word 按发布目录和重名后缀缩短文件名，保留原始标题及已有文件', async () => {
  await fs.mkdir(testRoot, {recursive:true});
  const root = await fs.mkdtemp(path.join(testRoot, 'word-path-'));
  const store = new Store(path.join(root, '资料'));
  try {
    const note = store.create().note;
    const parent = path.join(root, '深'.repeat(160 - root.length - 1));
    const base = path.join(parent, '随手记导出-2026-12-18-120016');
    await fs.mkdir(base, {recursive:true});
    const budget = 255 - path.join(base + ' (2)', '随手记-.docx').length;
    const title = '项'.repeat(budget - 1) + '📖' + '目'.repeat(50);
    store.save({...note, title});
    const write = (stage: string, folder: string) => exportDocx(store, stage, note.id, decodeFixture, folder);
    const folder = await writeNoteExport(base, write);
    assert.equal(folder, base + ' (2)');
    const name = (await fs.readdir(folder)).find(n => n.endsWith('.docx'))!;
    assert.equal(name, '随手记-' + '项'.repeat(budget - 1) + '.docx');
    assert.ok(path.join(folder, name).length <= 255);
    const entries = await zipEntries(path.join(folder, name));
    assert.ok(entries.get('word/document.xml')!.toString().includes(title));
    assert.equal(store.get(note.id).note.title, title);
    assert.deepEqual(await fs.readdir(base), []);
    const tooDeep = path.join(parent, '深'.repeat(62));
    await fs.mkdir(tooDeep);
    await assert.rejects(writeNoteExport(path.join(tooDeep, path.basename(base)), write), /Word 文档路径过长/);
    assert.deepEqual(await fs.readdir(tooDeep), []);
  } finally {
    store.close();
    await fs.rm(root, {recursive:true,force:true});
  }
});

test('Excel 附件按最终路径检查 218 和 219，重名后缀计入且不改原名', async t => {
  await fs.mkdir(testRoot, {recursive:true});
  const root = await fs.mkdtemp(path.join(testRoot, 'excel-export-'));
  const store = new Store(path.join(root, '资料'));
  t.after(async () => { store.close(); await fs.rm(root, {recursive:true,force:true}); });
  const note = store.create().note;
  const name = '项目预算 (最终版).XLSX';
  const source = path.join(root, name);
  await fs.writeFile(source, '第一份');
  const original = store.addFile(note.id, source);
  const write = (stage: string, folder: string) => exportDocx(store, stage, note.id, decodeFixture, folder);
  const baseFor = (limit: number) => {
    const folder = '随手记导出-2026-12-18-120016';
    const extra = limit - path.join(root, folder, '附件', name).length;
    return path.join(root, 'x'.repeat(extra - 1), folder);
  };
  const base = baseFor(218);
  await fs.mkdir(path.dirname(base));
  const exported = await writeNoteExport(base, write);
  const output = path.join(exported, '附件', name);
  assert.equal(output.length, 218);
  assert.equal(await fs.readFile(output, 'utf8'), '第一份');
  const tooLong = baseFor(219);
  await fs.mkdir(path.dirname(tooLong));
  const message = /Excel.*218.*更浅/;
  await assert.rejects(writeNoteExport(tooLong, write), message);
  assert.deepEqual(await fs.readdir(path.dirname(tooLong)), []);
  // The existing export forces the folder suffix " (2)".
  await assert.rejects(writeNoteExport(base, write), message);
  assert.deepEqual(await fs.readdir(path.dirname(base)), [path.basename(base)]);
  assert.equal(await fs.readFile(output, 'utf8'), '第一份');
  await fs.writeFile(source, '第二份');
  store.addFile(note.id, source);
  // A duplicate attachment, not the directory, now needs the four extra units.
  const duplicate = baseFor(215);
  await fs.mkdir(path.dirname(duplicate));
  await assert.rejects(writeNoteExport(duplicate, write), message);
  assert.deepEqual(await fs.readdir(path.dirname(duplicate)), []);
  const shorter = baseFor(214);
  await fs.mkdir(path.dirname(shorter));
  const retry = await writeNoteExport(shorter, write);
  const second = path.join(retry, '附件', '项目预算 (最终版) (2).XLSX');
  assert.equal(second.length, 218);
  assert.equal(await fs.readFile(second, 'utf8'), '第二份');
  assert.equal(await fs.readFile(store.assetPath(original), 'utf8'), '第一份');
});

test('网页导出按实际 Excel 文件路径检查，非表格附件不受 218 限制', async t => {
  await fs.mkdir(testRoot, {recursive:true});
  const root = await fs.mkdtemp(path.join(testRoot, 'excel-html-'));
  const store = new Store(path.join(root, '资料'));
  t.after(async () => { store.close(); await fs.rm(root, {recursive:true,force:true}); });
  const note = store.create().note;
  const base = path.join(root, 'x'.repeat(160 - root.length - 1), '随手记导出-2026-12-18-120016');
  await fs.mkdir(path.dirname(base));
  const write = (stage: string, folder: string) => exportHtml(store, stage, note.id, folder);
  const pdf = path.join(root, '说明.pdf');
  await fs.writeFile(pdf, '说明');
  store.addFile(note.id, pdf);
  const excel = path.join(root, '预算.xlsm');
  await fs.writeFile(excel, '表格');
  store.addFile(note.id, excel);
  await assert.rejects(writeNoteExport(base, write), /Excel.*预算\.xlsm.*218/);
  assert.deepEqual(await fs.readdir(path.dirname(base)), []);
  const retry = await writeNoteExport(path.join(root, '较短位置'), write);
  assert.equal((await fs.readdir(path.join(retry, '附件'))).length, 2);
});

test('导出写到一半空间不足时清理新文件，并保留原有目录', async () => {
  await fs.mkdir(testRoot, {recursive:true});
  const root = await fs.mkdtemp(path.join(testRoot, 'export-full-'));
  try {
    const base = path.join(root, '导出');
    await fs.mkdir(base);
    await assert.rejects(writeNoteExport(base, async dir => {
      await fs.writeFile(path.join(dir, '部分文档.docx'), 'partial');
      throw Object.assign(new Error('no space'), {code:'ENOSPC'});
    }), {code:'ENOSPC'});
    assert.deepEqual(await fs.readdir(root), ['导出']);
    assert.deepEqual(await fs.readdir(base), []);
  } finally { await fs.rm(root, {recursive:true,force:true}); }
});

test('EXIF 方向 1–8 对应旋转和镜像，支持两种字节序及损坏的偏移量', () => {
  // Encoded rows are 123 / 456. Verify actual pixel order, not just the aspect ratio.
  const expected = ['123456','321654','654321','456123','142536','415263','635241','362514'];
  const input = Buffer.from(Uint32Array.of(1,2,3,4,5,6).buffer);
  for (const [i, order] of expected.entries()) {
    const orientation = i + 1;
    const pixels = orientPixels(input, 3, 2, orientation);
    assert.equal(new Uint32Array(pixels.buffer).join(''), order);
    for (const le of [true, false]) {
      const jpeg = Buffer.from('ffd8ffe10022457869660000' + (le
        ? '49492a00080000000100120103000100000000000000'
        : '4d4d002a000000080001011200030000000100000000') +
        '00000000ffc0000b080002000301011100ffd9', 'hex');
      jpeg[le ? 30 : 31] = orientation;
      const info = jpegInfo(jpeg)!;
      assert.equal(info.orientation, orientation);
      assert.equal(jpeg[info.orientationByte], orientation);
      assert.deepEqual([info.width, info.height], orientation >= 5 ? [2,3] : [3,2]);
      jpeg.fill(0xff, 16, 20);
      assert.equal(jpegInfo(jpeg)?.orientation, 1);
    }
  }
});
