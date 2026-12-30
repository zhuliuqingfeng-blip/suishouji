import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import electronPath from 'electron';
import { _electron as electron } from 'playwright';
import { appRoot, testRoot } from './paths.mjs';
import { acceptOpenDialog, completeSaveDialog, dismissSaveDialog } from './windows-save-test.mjs';

await fs.mkdir(testRoot, { recursive: true });
const root = await fs.mkdtemp(path.join(testRoot, 'native-note-'));
const exe = process.env.NOTES_PACKAGED_EXE;
const flags = process.env.NOTES_TEST_ELECTRON_NO_SANDBOX === '1' ? ['--no-sandbox'] : [];
const data = path.join(root, 'data');
const exported = path.join(root, '会议 [终稿].ssj');
const text = path.join(root, '附件 (一).txt');
const png = path.join(appRoot, 'assets', 'icon.png');
const saveTitle = '导出手记文件';
const openTitle = '导入手记 ' + path.basename(root);
let app, page, pid;
const button = name => page.getByRole('button', { name, exact: true });
const toast = async message => {
  await page.locator('.toast').filter({ hasText: message }).waitFor();
  await button('关闭提示').click();
};
async function start() {
  app = await electron.launch({ executablePath: exe || electronPath, cwd: appRoot,
    args: exe ? flags : [...flags, appRoot], env: { ...process.env, VITE_DEV_SERVER_URL: '',
      NOTES_DATA_DIR: data, NOTES_TEST_MODE: '1', TEMP: root, TMP: root } });
  page = await app.firstWindow();
  page.setDefaultTimeout(12000);
  pid = await app.evaluate(({ BrowserWindow }) => {
    const win = BrowserWindow.getAllWindows()[0];
    if (win.isMaximized()) win.unmaximize();
    win.setContentSize(920, 650);
    return process.pid;
  });
  await button('全部记录').waitFor();
  assert.equal((await page.evaluate(() => window.notes.info())).dataDir, data);
}
async function close() {
  if (!app) return;
  dismissSaveDialog(pid, saveTitle);
  dismissSaveDialog(pid, openTitle);
  await app.close();
  app = null;
}

try {
  await start();
  await fs.writeFile(text, '可继续编辑的测试手记');
  const id = await page.evaluate(async ({ text, png }) => {
    const { note } = await window.notes.create();
    const [image] = await window.notes.importPaths(note.id, [png, text]);
    await window.notes.save({ ...note, title: '初稿', tags: ['会议', '随手记'], document: { type: 'doc', content: [
      { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: '会议纪要' }] },
      { type: 'image', attrs: { assetId: image.id, width: 280 } },
      { type: 'paragraph', content: [{ type: 'text', text: '重点内容', marks: [{ type: 'bold' }] }] },
    ] } });
    return note.id;
  }, { text, png });
  await fs.unlink(text);
  await button('全部记录').click();
  await page.locator('.note-card').filter({ hasText: '初稿' }).click();
  const title = page.getByLabel('记录标题', { exact: true });
  await title.fill('会议定稿');
  await button('更多记录操作').click();
  await button('导出手记文件（.ssj）').click();
  await completeSaveDialog(page, pid, '随手记-会议定稿.ssj', exported.slice(0, -4), saveTitle);
  await toast('已导出 会议 [终稿].ssj');
  assert.ok((await fs.stat(exported)).size > 0);
  const original = await page.evaluate(id => window.notes.get(id), id);
  await button('返回手记库').click();
  await page.locator('.note-card').click({ button: 'right' });
  const menu = page.getByRole('menu', { name: '记录右键菜单' });
  assert.ok(await menu.evaluate(el => el.getBoundingClientRect().bottom <= innerHeight));
  await menu.getByText('导出手记文件（.ssj）').click();
  await completeSaveDialog(page, pid, '随手记-会议定稿.ssj', null, saveTitle);
  await page.waitForFunction(() => !document.querySelector('.import-note').disabled);
  assert.equal((await fs.readdir(root)).filter(name => name.endsWith('.ssj')).length, 1);
  console.log('临近编辑后导出、真实保存窗口、自动补扩展名、列表右键和取消通过');

  // Preselect our own file in the real Windows picker. Stub only the final
  // confirmation so both choices and the displayed preview can be asserted.
  await app.evaluate(({ dialog }, { exported, openTitle }) => {
    const pick = dialog.showOpenDialog.bind(dialog);
    dialog.showOpenDialog = async (window, options) => {
      if (options.filters[0].extensions.join() !== 'ssj') throw Error('手记文件筛选错误');
      const selected = await pick(window, { ...options, title: openTitle, defaultPath: exported });
      if (selected.filePaths[0] !== exported) throw Error('仅允许选择测试手记');
      return selected;
    };
    globalThis.previews = [];
    dialog.showMessageBox = async (_window, options) => {
      globalThis.previews.push(options);
      return { response: globalThis.previews.length === 1 ? 0 : 1 };
    };
  }, { exported, openTitle });
  const input = page.getByLabel('搜索记录', { exact: true });
  await input.fill('这条搜索没有结果');
  await page.locator('.list-empty').waitFor();
  assert.ok(await page.locator('.navigation-tools').evaluate(el => el.getBoundingClientRect().right <= innerWidth));
  await page.screenshot({ path: path.join(root, 'library.png') });
  await button('数据与设置').click();
  await button('导入手记文件（.ssj）').click();
  await acceptOpenDialog(pid, openTitle);
  await page.waitForFunction(() => !document.querySelector('.import-note').disabled);
  const preview = await app.evaluate(() => globalThis.previews[0]);
  assert.match(preview.message, /会议定稿/);
  assert.match(preview.detail, /1 张图片 · 1 个附件 · 2 个标签/);
  assert.equal(await input.inputValue(), '这条搜索没有结果');
  assert.equal((await page.evaluate(() => window.notes.list({}))).length, 1);
  await button('导入手记').click();
  await acceptOpenDialog(pid, openTitle);
  await toast('已导入为新手记');
  await fs.unlink(exported);
  const copy = await page.evaluate(async id => {
    const list = await window.notes.list({});
    if (list.length !== 2) throw Error('手记数量错误');
    return window.notes.get(list.find(note => note.id !== id).id);
  }, id);
  assert.equal(copy.note.title, '会议定稿');
  assert.equal(await title.inputValue(), '会议定稿');
  assert.equal(await page.locator('.tiptap h2').innerText(), '会议纪要');
  assert.equal(await page.locator('.tiptap strong').innerText(), '重点内容');
  assert.equal(await page.locator('.tiptap img').getAttribute('width'), '280');
  await page.waitForFunction(() => document.querySelector('.tiptap img')?.naturalWidth > 0);
  assert.deepEqual(copy.note.tags, ['会议', '随手记']);
  assert.deepEqual(await page.locator('.tag-chip').allInnerTexts(), ['# 会议', '# 随手记']);
  await button('打开附件 附件 (一).txt').waitFor();
  assert.equal(await fs.readFile(path.join(data, copy.attachments[1].relativePath), 'utf8'), '可继续编辑的测试手记');
  await button('更多记录操作').click();
  await page.screenshot({ path: path.join(root, 'editor.png') });
  await page.keyboard.press('Escape');
  await title.fill('独立编辑');
  await page.locator('.tiptap strong').click();
  await page.keyboard.press('End');
  await page.keyboard.insertText('继续记录');
  await page.keyboard.press('Control+s');
  await page.getByText('所有更改已保存', { exact: true }).waitFor();
  await close();
  await start();
  await button('继续上次记录').click();
  assert.equal(await page.getByLabel('记录标题', { exact: true }).inputValue(), '独立编辑');
  assert.match(await page.locator('.tiptap').innerText(), /继续记录/);
  await page.waitForFunction(() => document.querySelector('.tiptap img')?.naturalWidth > 0);
  assert.deepEqual(await page.evaluate(id => window.notes.get(id), id), original);
  console.log('导入取消、预览、解除筛选、打开副本、原图、附件、标签、重启编辑和原手记隔离通过', root);
} catch (error) {
  if (page && !page.isClosed()) {
    console.error(root, await page.locator('.toast').allTextContents());
    await page.screenshot({ path: path.join(root, 'failure.png') }).catch(() => {});
  }
  throw error;
} finally { await close(); }
