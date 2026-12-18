import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as yauzl from 'yauzl';
import {testRoot} from '../scripts/paths.mjs';
import {Store} from '../electron/store.js';
import {exportDocx} from '../electron/docx-export.js';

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
    const note=store.create().note; const image=store.addImage(note.id,new Uint8Array(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64')),'image/png');
    const source=path.join(root,'会议 记录(最终).txt'); await fs.writeFile(source,'附件内容'); const file=store.addFile(note.id,source);
    store.save({...note,title:'导出测试',tags:['工作'],document:{type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'正文内容',marks:[{type:'bold'}]}]},{type:'image',attrs:{assetId:image.id}},{type:'paragraph',content:[{type:'text',text:'之后的文字'}]}]}});
    const destination=path.join(root,'导出'); const docx=await exportDocx(store,destination,note.id); const entries=await zipEntries(docx);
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
    const file = await exportDocx(store, folder, note.id);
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
    const file = store.addFile(note.id, original);
    await fs.unlink(store.assetPath(file));
    const out = path.join(root, '导出');
    await assert.rejects(exportDocx(store, out, note.id), /项目说明\.txt/);
    assert.ok(!(await fs.readdir(out)).some(n => n.endsWith('.docx')));
    assert.equal(await fs.readFile(original, 'utf8'), '样本');
  } finally {
    store.close();
    await fs.rm(root, {recursive:true,force:true});
  }
});
