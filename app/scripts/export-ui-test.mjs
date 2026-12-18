import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { _electron as electron } from 'playwright';
import electronPath from 'electron';
import koffi from 'koffi';
import { openPromise } from 'yauzl';
import { appRoot, testRoot } from './paths.mjs';

await fs.mkdir(testRoot, { recursive: true });
const root = await fs.mkdtemp(path.join(testRoot, 'export-ui-'));
const out = path.join(root, '导出 资料');
const data = path.join(root, 'data');
await fs.mkdir(out);
const file = path.join(root, '会议 笔记(终稿).txt');
await fs.writeFile(file, '初稿');
const png = path.join(appRoot, 'assets', 'icon.png');

const user32 = koffi.load('user32.dll');
const findDialog = user32.func('void * __stdcall FindWindowW(str16 className, str16 title)');
const windowPid = user32.func('uint32_t __stdcall GetWindowThreadProcessId(void *window, _Out_ uint32_t *pid)');
const postMessage = user32.func('int __stdcall PostMessageW(void *window, uint32_t message, uintptr_t param, intptr_t argument)');
const visible = user32.func('int __stdcall IsWindowVisible(void *window)');
let app, page, pid;
const title = '随手记导出测试 ' + path.basename(root);
function testDialog() {
  const handle = findDialog('#32770', title);
  const owner = [0];
  if (!handle) return;
  windowPid(handle, owner);
  if (owner[0] === pid && visible(handle)) return handle;
}
async function finishPicker(cancel = false) {
  for (let i = 0; i < 120; i++) {
    if (testDialog()) {
      await wait(450);
      const handle = testDialog();
      if (handle) {
        assert.ok(postMessage(handle, 0x0111, cancel ? 2 : 1, 0));
        return;
      }
    }
    await wait(100);
  }
  throw new Error('没有打开文件夹选择框。' + await page.locator('.toast').allTextContents());
}
async function wordXml(dir, name) {
  const zip = await openPromise(path.join(dir, name));
  for await (const entry of zip.eachEntry()) {
    if (entry.fileName === 'word/document.xml') {
      const stream = await zip.openReadStreamPromise(entry);
      return Buffer.concat(await Array.fromAsync(stream)).toString('utf8');
    }
  }
  throw new Error('没有正文');
}
try {
  const exe = process.env.NOTES_PACKAGED_EXE;
  const flags = process.env.NOTES_TEST_ELECTRON_NO_SANDBOX === '1' ? ['--no-sandbox'] : [];
  app = await electron.launch({
    executablePath: exe || electronPath, cwd: appRoot, args: exe ? flags : [appRoot, ...flags],
    env: { ...process.env, TEMP: root, TMP: root, VITE_DEV_SERVER_URL: '', NOTES_TEST_MODE: '1', NOTES_DATA_DIR: data }
  });
  page = await app.firstWindow();
  page.setDefaultTimeout(10000);
  pid = await app.evaluate(({ dialog, shell }, { title, out }) => {
    // Show the real Windows picker, limited to this test's own output path.
    const pick = dialog.showOpenDialog.bind(dialog);
    globalThis.opened = [];
    // Only DOCX export is under test. Point the process at an unavailable
    // temporary directory after startup to reproduce the original failure.
    process.env.TEMP = process.env.TMP = out + '\\nonexistent\\temp';
    dialog.showOpenDialog = async (win, options) => {
      const result = await pick(win, { ...options, title, defaultPath: out });
      if (!result.canceled && result.filePaths[0] !== out) throw new Error('选择了测试目录之外的位置，已阻止写入');
      return result;
    };
    shell.openPath = async folder => { globalThis.opened.push(folder); return ''; };
    return process.pid;
  }, { title, out });
  await page.locator('.home-mode').waitFor();
  assert.equal((await page.evaluate(() => window.notes.info())).dataDir, data);
  await page.getByRole('button', { name: '数据与设置', exact: true }).click();
  const settings = page.locator('.settings-menu');
  await settings.waitFor();
  assert.equal(await settings.getByText('导出全部记录', { exact: true }).count(), 0);
  for (const label of ['备份全部数据', '从备份恢复', '查看回收站']) {
    assert.ok(await settings.getByRole('button', { name: label }).isVisible());
  }
  assert.equal(await settings.locator('.menu-line').count(), 1);
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  console.log('设置菜单已移除整库导出，备份、恢复和回收站入口仍可见');
  const id = await page.evaluate(async ({ file, png }) => {
    const { note } = await window.notes.create();
    const [image] = await window.notes.importPaths(note.id, [png, file]);
    await window.notes.save({ ...note, title: '单条导出测试', tags: ['记录'], document: { type: 'doc', content: [
      { type: 'paragraph', content: [{ type: 'text', text: '正文与图片', marks: [{ type: 'bold' }] }] },
      { type: 'image', attrs: { assetId: image.id, width: 280 } }
    ] } });
    return note.id;
  }, { file, png });
  await fs.writeFile(file, '终稿');
  await page.evaluate(({ id, file }) => window.notes.importPaths(id, [file]), { id, file });
  await fs.unlink(file);
  await page.getByRole('button', { name: '全部记录', exact: true }).click();
  const row = page.locator('.note-card').filter({ hasText: '单条导出测试' });
  await row.click();
  const more = page.getByRole('button', { name: '更多记录操作' });
  const word = page.getByRole('button', { name: /导出 Word/ });
  await more.click();
  await word.click();
  await finishPicker(true);
  await page.waitForFunction(() => !document.querySelector('[aria-label="更多记录操作"]').disabled);
  assert.deepEqual(await fs.readdir(out), []);
  console.log('取消原生选择框，没有写入文件');
  await page.getByLabel('记录标题', { exact: true }).fill('单条导出测试 · 修改后');
  await more.click();
  await word.click();
  await finishPicker();
  const result = async () => {
    await page.locator('.toast').waitFor();
    const message = await page.locator('.toast').textContent();
    assert.match(message, /^已导出/);
    await page.getByRole('button', { name: '关闭提示', exact: true }).click();
    return app.evaluate(() => globalThis.opened.at(-1));
  };
  const dir = await result();
  assert.equal(path.dirname(dir), out);
  const xml = await wordXml(dir, '随手记-单条导出测试 · 修改后.docx');
  assert.match(xml, /正文与图片/);
  assert.match(xml, /r:embed=/);
  assert.match(xml, /会议 笔记\(终稿\) \(2\)\.txt/);
  const assets = path.join(dir, '附件');
  assert.equal(await fs.readFile(path.join(assets, '会议 笔记(终稿).txt'), 'utf8'), '初稿');
  assert.equal(await fs.readFile(path.join(assets, '会议 笔记(终稿) (2).txt'), 'utf8'), '终稿');
  assert.deepEqual(await fs.readFile(path.join(assets, 'icon.png')), await fs.readFile(png));
  console.log('编辑页 Word 导出、最新标题、图文和同名附件通过', dir);
  await page.getByRole('button', { name: '返回手记库', exact: true }).click();
  for (const format of ['网页', 'Word']) {
    await row.click({ button: 'right' });
    await page.getByRole('menuitem', { name: new RegExp('导出' + (format === 'Word' ? ' ' : '') + format) }).click();
    await finishPicker();
    const folder = await result();
    assert.notEqual(folder, dir);
    if (format === '网页') {
      assert.match(await fs.readFile(path.join(folder, id + '.html'), 'utf8'), /正文与图片/);
      await fs.access(path.join(folder, '打开我的记录.html'));
    } else assert.equal(await wordXml(folder, '随手记-单条导出测试 · 修改后.docx'), xml);
    console.log('手记库右键导出', format, '通过');
  }
} catch (error) {
  if (page && !page.isClosed()) console.error(await page.locator('.toast').allTextContents());
  throw error;
} finally {
  const handle = testDialog();
  if (handle) postMessage(handle, 0x0111, 2, 0);
  if (app) await app.close();
}
