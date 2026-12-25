import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import electronPath from 'electron';
import koffi from 'koffi';
import { _electron as electron } from 'playwright';
import { ZipFile } from 'yazl';
import { appRoot, testRoot } from './paths.mjs';

await fs.mkdir(testRoot, { recursive: true });
const root = await fs.mkdtemp(path.join(testRoot, 'attachments-'));
const data = path.join(root, 'data');
const temp = await fs.mkdtemp(path.join(root, 'open-'));
const baseline = process.env.NOTES_ATTACHMENT_BASELINE_EXE;
const packaged = process.env.NOTES_PACKAGED_EXE;
const realOpen = process.env.NOTES_ATTACHMENT_TEST_REAL_OPEN === '1';
let instance, page, appPid, desktopFolder;

const user32 = koffi.load('user32.dll');
const findWindow = user32.func('void * __stdcall FindWindowW(str16 className, str16 title)');
const windowPid = user32.func('uint32_t __stdcall GetWindowThreadProcessId(void *window, _Out_ uint32_t *pid)');
const getWindow = user32.func('void * __stdcall GetWindow(void *window, uint32_t relation)');
const getClassName = user32.func('int __stdcall GetClassNameW(void *window, void *text, int characters)');
const dialogItem = user32.func('void * __stdcall GetDlgItem(void *dialog, int id)');
const controlId = user32.func('int __stdcall GetDlgCtrlID(void *window)');
const sendTextMessage = user32.func('intptr_t __stdcall SendMessageTimeoutW(void *window, uint32_t message, uintptr_t param, void *text, uint32_t flags, uint32_t timeout, void *result)');
const postCommand = user32.func('int __stdcall PostMessageW(void *window, uint32_t message, uintptr_t param, intptr_t argument)');
const WM_COMMAND = 0x0111, WM_SETTEXT = 0x000c, WM_GETTEXT = 0x000d;
const IDOK = 1, IDCANCEL = 2;

function ownSaveDialog(title = '附件另存为') {
  const window = findWindow('#32770', title);
  if (!window) return null;
  const pid = [0];
  windowPid(window, pid);
  return pid[0] === appPid ? window : null;
}

function windowClass(window) {
  const value = Buffer.alloc(256);
  const length = getClassName(window, value, value.length / 2);
  return value.toString('utf16le', 0, length * 2);
}

function filenameControl(parent) {
  for (let child = getWindow(parent, 5); child; child = getWindow(child, 2)) {
    if (controlId(child) === 1001 && windowClass(child) === 'Edit') return child;
    const edit = filenameControl(child);
    if (edit) return edit;
  }
  return null;
}

function chooseDialogButton(window, id) {
  return postCommand(window, WM_COMMAND, id, dialogItem(window, id) ?? 0);
}

async function finishSaveDialog(expectedName, selected, title) {
  let window, edit, initialName;
  const deadline = Date.now() + 10_000;
  const current = Buffer.alloc(1024);
  do {
    window = ownSaveDialog(title);
    if (window) {
      edit = filenameControl(window) || dialogItem(window, 0x0480);
      if (edit && sendTextMessage(edit, WM_GETTEXT, current.length / 2, current, 2, 1500, null)) {
        initialName = current.toString('utf16le').split('\0', 1)[0];
        if (initialName) break;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 75));
  } while (Date.now() < deadline);
  const toast = () => page.locator('.toast').textContent({ timeout: 500 }).catch(() => '');
  if (!window) throw new Error(`未找到进程 ${appPid} 的原生另存窗口。${await toast()}`);
  assert.ok(edit, '原生另存窗口未显示文件名输入框');
  assert.equal(initialName, expectedName);
  if (selected) assert.ok(sendTextMessage(edit, WM_SETTEXT, 0, Buffer.from(`${selected}\0`, 'utf16le'), 2, 1500, null));
  assert.ok(chooseDialogButton(window, selected ? IDOK : IDCANCEL));
}

async function start(exe) {
  const flags = process.env.NOTES_TEST_ELECTRON_NO_SANDBOX === '1' ? ['--no-sandbox'] : [];
  instance = await electron.launch({ executablePath: exe || electronPath, cwd: appRoot,
    args: exe ? flags : [...flags, '.'], env: { ...process.env, TEMP: temp, TMP: temp, NOTES_TEST_MODE: '1', NOTES_DATA_DIR: data } });
  page = await instance.firstWindow();
  appPid = await instance.evaluate(() => process.pid);
  page.setDefaultTimeout(12_000);
  await page.getByRole('button', { name: '数据与设置', exact: true }).waitFor();
}

async function close() {
  if (!instance) return;
  const window = ownSaveDialog() || ownSaveDialog('图片另存为');
  if (window) postCommand(window, 0x0010, 0, 0);
  await instance.close();
  instance = undefined;
  appPid = undefined;
}

function pdfFixture() {
  const content = 'BT /F1 18 Tf 24 80 Td (Attachment test) Tj ET\n';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 150] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let document = '%PDF-1.4\n';
  const offsets = objects.map((body, index) => {
    const start = document.length;
    document += `${index + 1} 0 obj\n${body}\nendobj\n`;
    return `${String(start).padStart(10, '0')} 00000 n \n`;
  });
  return Buffer.from(document + `xref\n0 6\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${document.length}\n%%EOF\n`);
}

async function zipFixture(entries) {
  const zip = new ZipFile();
  for (const [name, xml] of Object.entries(entries)) zip.addBuffer(Buffer.from(xml), name);
  zip.end();
  return Buffer.concat(await Array.fromAsync(zip.outputStream));
}

function officeEntries(part, type, xml) {
  return {
    '[Content_Types].xml': `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/${part}" ContentType="${type}"/>${part.startsWith('xl/') ? '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' : ''}</Types>`,
    '_rels/.rels': `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="${part}"/></Relationships>`,
    [part]: xml,
  };
}

const pdf = 'FPGA调试记录.pdf';
const dottedPdf = '报告..pdf';
const hiddenFile = '.env';
const clickOnce = '部署清单.APPLICATION';
const appInstaller = '应用安装清单.APPINSTALLER';
const word = '文档 （会议） [v1] & 校稿.docx';
const excel = '数据 (第 2 版) ＋备份.XLSX';
const legacyName = '普通旧附件 [保留].txt';
const lostName = '旧名暂缺.txt';
const fallbackName = '未命名附件.txt';
const zipName = '附件 (归档).zip';
const image = '原图 (一) [随手记] & 照片.png';
const files = new Map([
  [pdf, pdfFixture()],
  [dottedPdf, pdfFixture()],
  [hiddenFile, Buffer.from('TEST_ATTACHMENT=synthetic\n')],
  [clickOnce, Buffer.from('<test-fixture/>')],
  [appInstaller, Buffer.from('<test-fixture/>')],
  [word, await zipFixture(officeEntries('word/document.xml', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Attachment test</w:t></w:r></w:p></w:body></w:document>'))],
  [excel, await zipFixture({ ...officeEntries('xl/workbook.xml', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml', '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="附件测试" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>',
    'xl/worksheets/sheet1.xml': '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1"><v>42</v></c></row></sheetData></worksheet>',
  })],
  [zipName, await zipFixture({ '示例.txt': 'ZIP attachment fixture' })],
  [legacyName, Buffer.from('legacy attachment with original metadata')],
  [lostName, Buffer.from('legacy attachment without original name')],
  [image, await fs.readFile(path.join(appRoot, 'assets', 'icon.png'))],
]);
const source = name => path.join(root, name);
for (const [name, bytes] of files) await fs.writeFile(source(name), bytes);

const openButton = name => page.getByRole('button', { name: `打开附件 ${name}`, exact: true });
const menuButton = name => page.getByRole('button', { name: `附件操作 ${name}`, exact: true });
const resume = () => page.getByRole('button', { name: '继续上次记录', exact: true }).click();
const get = id => page.evaluate(id => window.notes.get(id), id);

async function instrument() {
  await instance.evaluate(({ app, dialog, Menu, shell }, { realOpen, temp }) => {
    app.setPath('temp', temp);
    const originalOpen = shell.openPath;
    const state = globalThis.attachmentTest = { opens: [], confirmations: [], menus: [] };
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: state.pick });
    dialog.showSaveDialog = async () => {
      return { canceled: !state.destination, filePath: state.destination };
    };
    dialog.showMessageBox = async (_window, options) => {
      state.confirmations.push(options);
      return { response: state.messageResponse ?? 1 };
    };
    Menu.prototype.popup = function (options) {
      state.menus.push(this.items.map(item => item.label));
      this.items.find(item => item.label === state.action)?.click();
      options.callback?.();
    };
    shell.openPath = async file => {
      const dispatched = realOpen && file.endsWith('FPGA调试记录.pdf');
      const error = state.openError || (dispatched ? await originalOpen(file) : '');
      state.opens.push({ file, error, dispatched });
      return error;
    };
  }, { realOpen, temp });
}

const configure = patch => instance.evaluate((_electron, patch) => Object.assign(globalThis.attachmentTest, patch), patch);
const readState = key => instance.evaluate((_electron, key) => globalThis.attachmentTest[key], key);

async function verifyImageSave(detail, imageAsset, pdfAsset) {
  const output = path.join(root, '单独另存');
  await fs.mkdir(output);
  const dialog = (selected, name = image) => finishSaveDialog(name, selected, '图片另存为');
  const saveById = asset => page.evaluate(id => window.notes.saveImageAs(id), asset.id);
  const picture = page.locator('.tiptap img');
  await configure({ action: '图片另存为' });
  await picture.click({ button: 'right' });
  const target = path.join(output, image);
  await dialog(target);
  await page.getByText(`已保存 ${image}`, { exact: true }).waitFor();
  assert.deepEqual((await readState('menus')).at(-1), ['复制图片', '图片另存为']);
  assert.deepEqual(await fs.readFile(target), files.get(image));

  // A save must work over the preview without closing it or obscuring the result.
  const preview = page.getByRole('dialog', { name: '查看图片' });
  await picture.dblclick();
  const saveButton = preview.getByRole('button', { name: '另存为' });
  await fs.writeFile(target, 'keep existing');
  await saveButton.click();
  await dialog(target);
  const duplicate = path.parse(image).name + ' (2).png';
  const toast = page.getByText(`已保留同名文件，副本保存为 ${duplicate}`, { exact: true });
  await toast.waitFor();
  assert.ok(await toast.evaluate(el => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }));
  assert.equal(await fs.readFile(target, 'utf8'), 'keep existing');
  assert.deepEqual(await fs.readFile(path.join(output, duplicate)), files.get(image));
  await preview.locator('img').click({ button: 'right' });
  await dialog(path.join(output, '修改名称 v1.2'));
  await page.getByText('已保存 修改名称 v1.2.png', { exact: true }).waitFor();
  assert.deepEqual(await fs.readFile(path.join(output, '修改名称 v1.2.png')), files.get(image));
  await preview.getByRole('button', { name: '关闭图片' }).click();

  const cancelled = saveById(imageAsset);
  await dialog();
  assert.equal(await cancelled, null);
  assert.equal((await fs.readdir(output)).length, 3);
  const blocked = assert.rejects(saveById(imageAsset), /数据目录以外/);
  await dialog(path.join(data, image));
  await blocked;
  await assert.rejects(saveById(pdfAsset), /仅用于手记图片/);
  assert.deepEqual(await get(detail.note.id), detail);
  assert.deepEqual(await fs.readFile(path.join(data, imageAsset.relativePath)), files.get(image));

  // Exercise other formats and the clipboard import API without touching the system clipboard.
  const [jpeg, webp] = await page.evaluate(() => ['jpeg', 'webp'].map(format =>
    document.createElement('canvas').toDataURL('image/' + format).split(',')[1]));
  const formats = new Map([
    ['原片.JPEG', Buffer.from(jpeg, 'base64')], ['透明背景.webp', Buffer.from(webp, 'base64')],
    ['位图.bmp', Buffer.from('424d3a0000000000000036000000280000000100000001000000010018000000000004000000000000000000000000000000000000003366ff00', 'hex')],
    ['两帧动画.gif', Buffer.from('47494638396101000100800000000000ffffff21ff0b4e45545343415045322e30030100000021f904000a0000002c000000000100010000020244010021f904000a0000002c00000000010001000002024c01003b', 'hex')],
  ]);
  for (const [name, bytes] of formats) await fs.writeFile(source(name), bytes);
  const assets = await page.evaluate(async ({ paths, png }) => {
    const { note } = await window.notes.create();
    const imported = await window.notes.importPaths(note.id, paths);
    const pasted = await window.notes.pasteImage(note.id, new Uint8Array(png), 'image/png');
    const images = [...imported, pasted];
    await window.notes.save({ ...note, title: '多图另存', document: {
      type: 'doc', content: images.map(asset => ({ type: 'image', attrs: { assetId: asset.id, width: 120 } })),
    } });
    return images;
  }, { paths: Array.from(formats.keys(), source), png: Array.from(files.get(image)) });
  formats.set(assets.at(-1).name, files.get(image));
  await page.getByRole('button', { name: '全部记录', exact: true }).click();
  await page.locator(`[data-note-id="${assets[0].noteId}"] .note-card`).click();
  // The right-click target takes precedence over the previous node selection.
  await picture.first().click();
  await page.locator('.tiptap img.ProseMirror-selectednode').waitFor();
  await picture.nth(1).click({ button: 'right' });
  await dialog(path.join(output, '第二张'), assets[1].name);
  await page.getByText('已保存 第二张.webp', { exact: true }).waitFor();
  assert.deepEqual(await fs.readFile(path.join(output, '第二张.webp')), formats.get(assets[1].name));
  for (const asset of assets) {
    const saving = saveById(asset);
    const name = asset.name === '原片.JPEG' ? '原片.jpg' : asset.name;
    await dialog(path.join(output, name), asset.name);
    assert.deepEqual(await saving, { name, renamed: false });
    assert.deepEqual(await fs.readFile(path.join(output, name)), formats.get(asset.name));
  }
  await fs.unlink(path.join(data, assets[1].relativePath));
  await picture.nth(1).click({ button: 'right' });
  await page.getByText('原图已丢失，可尝试从备份恢复', { exact: true }).waitFor();
}

const openCopies = [];
async function verifyOpen(name, expected, button) {
  const count = (await readState('opens')).length;
  await button.click();
  const deadline = Date.now() + 12_000;
  while ((await readState('opens')).length === count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 75));
  const opened = (await readState('opens'))[count];
  assert.ok(opened, `Windows open should receive ${name}. ${await page.locator('.toast').textContent({ timeout: 500 }).catch(() => '')}`);
  assert.equal(opened.error, '');
  assert.equal(path.basename(opened.file), name);
  assert.deepEqual(await fs.readFile(opened.file), files.get(expected));
  if (!opened.dispatched) openCopies.push(opened.file);
  return opened;
}

try {
  await start(baseline);
  const baselineVersion = await page.evaluate(async () => (await window.notes.info()).version);
  await page.keyboard.press('Control+n');
  await page.getByLabel('记录标题').fill('普通文件附件验收');
  await page.keyboard.press('Control+s');
  await page.getByText('所有更改已保存', { exact: true }).waitFor();
  const seeded = await page.evaluate(async paths => {
    const [note] = await window.notes.list({});
    const [legacy, lost] = await window.notes.importPaths(note.id, paths);
    return { id: note.id, legacy, lost };
  }, [source(legacyName), source(lostName)]);
  await close();
  const db = new DatabaseSync(path.join(data, 'notes.sqlite'));
  try { db.prepare('UPDATE attachments SET name=? WHERE id=?').run(path.basename(seeded.lost.relativePath), seeded.lost.id); }
  finally { db.close(); }

  await start(packaged);
  await instrument();
  const version = await page.evaluate(async () => (await window.notes.info()).version);
  if (baseline) assert.notEqual(baselineVersion, version);
  await resume();
  await openButton(legacyName).waitFor();
  await openButton(fallbackName).waitFor();
  assert.equal((await get(seeded.id)).attachments.find(asset => asset.id === seeded.legacy.id).relativePath, seeded.legacy.relativePath);
  await verifyOpen(fallbackName, lostName, openButton(fallbackName));

  const imported = [pdf, dottedPdf, hiddenFile, clickOnce, appInstaller, word, excel, zipName, image];
  await configure({ pick: imported.map(source) });
  await page.getByRole('button', { name: '添加附件', exact: true }).click();
  for (const name of imported.slice(0, -1)) await openButton(name).waitFor();
  await page.locator('.tiptap img').waitFor();
  await page.keyboard.press('Control+s');
  await page.getByText('所有更改已保存', { exact: true }).waitFor();
  for (const name of files.keys()) await fs.unlink(source(name));
  await close();

  await start(packaged);
  await instrument();
  await resume();
  await openButton(dottedPdf).getByText(/^PDF · /).waitFor();
  await openButton(hiddenFile).getByText(/^文件 · /).waitFor();
  await page.getByText(/另存到临时目录之外/).waitFor();
  assert.equal(await openButton(pdf).getAttribute('aria-describedby'), 'attachment-open-hint');
  const output = process.env.NOTES_ATTACHMENT_TEST_DESKTOP === '1'
    ? desktopFolder = await fs.mkdtemp(path.join(await instance.evaluate(({ app }) => app.getPath('desktop')), '随手记附件验收-'))
    : root;
  const pdfOpened = await verifyOpen(pdf, pdf, openButton(pdf));
  assert.equal(pdfOpened.dispatched, realOpen);
  await configure({ action: '打开临时副本' });
  await verifyOpen(word, word, menuButton(word));
  await verifyOpen(excel, excel, openButton(excel));
  for (const installerName of [clickOnce, appInstaller]) {
    const asset = (await get(seeded.id)).attachments.find(asset => asset.name === installerName);
    assert.equal(path.extname(asset.relativePath), '.bin');
    await configure({ messageResponse: 0 });
    const dispatchedBefore = (await readState('opens')).length;
    await page.evaluate(id => window.notes.openAttachment(id), asset.id);
    assert.equal((await readState('opens')).length, dispatchedBefore);
    const confirmation = (await readState('confirmations')).at(-1);
    assert.equal(confirmation.message, `打开可执行附件“${installerName}”？`);
    assert.equal(confirmation.defaultId, 0);
    assert.equal(confirmation.cancelId, 0);
    await configure({ messageResponse: 1 });
    await verifyOpen(installerName, installerName, openButton(installerName));
  }

  async function save(name, destination, trigger, selected = destination) {
    await configure({ action: '另存为' });
    await trigger();
    await finishSaveDialog(name, selected);
    const expected = path.basename(destination);
    await page.getByText(`已保存 ${expected}`, { exact: true }).waitFor();
    assert.deepEqual(await fs.readFile(destination), files.get(name === fallbackName ? lostName : name));
  }

  const pdfDestination = path.join(output, pdf);
  await save(pdf, pdfDestination, () => openButton(pdf).click({ button: 'right' }));
  const olderContent = Buffer.from('already exists, must stay');
  await fs.writeFile(pdfDestination, olderContent);
  await menuButton(pdf).click();
  await finishSaveDialog(pdf, pdfDestination);
  await page.getByText('已保留同名文件，副本保存为 FPGA调试记录 (2).pdf', { exact: true }).waitFor();
  assert.deepEqual(await fs.readFile(pdfDestination), olderContent);
  assert.deepEqual(await fs.readFile(path.join(output, 'FPGA调试记录 (2).pdf')), files.get(pdf));
  await save(pdf, path.join(output, '修改后名称.pdf'), () => menuButton(pdf).click(), path.join(output, '修改后名称'));
  await save(word, path.join(output, word), () => menuButton(word).click());
  await save(excel, path.join(output, excel), () => menuButton(excel).click());
  await save(zipName, path.join(output, zipName), () => menuButton(zipName).click());
  await save(fallbackName, path.join(output, fallbackName), () => menuButton(fallbackName).click());
  for (const labels of await readState('menus')) assert.deepEqual(labels, ['打开临时副本', '另存为']);

  const detail = await get(seeded.id);
  const pdfAsset = detail.attachments.find(asset => asset.name === pdf);
  assert.notEqual(path.basename(pdfAsset.relativePath), pdf);
  const cancelled = page.evaluate(id => window.notes.saveAttachmentAs(id), pdfAsset.id);
  await finishSaveDialog(pdf);
  assert.equal(await cancelled, null);
  const refused = assert.rejects(page.evaluate(id => window.notes.saveAttachmentAs(id), pdfAsset.id), /数据目录以外/);
  await finishSaveDialog(pdf, path.join(data, pdf));
  await refused;
  await assert.rejects(fs.access(path.join(data, pdf)), { code: 'ENOENT' });
  await configure({ openError: 'no associated application' });
  await openButton(pdf).click();
  await page.getByText(`无法打开“${pdf}”，请检查 Windows 是否已设置能打开此类文件的默认应用`, { exact: true }).waitFor();
  assert.deepEqual(await fs.readFile(path.join(data, pdfAsset.relativePath)), files.get(pdf));

  const imageNode = page.locator('.tiptap img');
  assert.equal(await imageNode.evaluate(element => element.complete && element.naturalWidth > 0), true);
  assert.equal(await menuButton(image).count(), 0);
  await imageNode.dblclick();
  await page.getByRole('dialog', { name: '查看图片' }).waitFor();
  await page.keyboard.press('Escape');
  const imageAsset = detail.attachments.find(asset => asset.name === image);
  await assert.rejects(page.evaluate(id => window.notes.saveAttachmentAs(id), imageAsset.id), /仅用于普通文件附件/);
  const imageBytes = await page.evaluate(async id => Array.from((await window.notes.readImageForClipboard(id)).bytes), imageAsset.id);
  assert.deepEqual(Buffer.from(imageBytes), files.get(image));
  assert.deepEqual(await fs.readFile(path.join(data, imageAsset.relativePath)), files.get(image));

  const archive = path.join(root, '全部资料备份.zip');
  await configure({ destination: archive, pick: [archive] });
  assert.equal(await page.evaluate(() => window.notes.backup()), archive);
  await page.evaluate(id => window.notes.trash(id), seeded.id);
  assert.ok((await get(seeded.id)).note.deletedAt);
  assert.equal(await page.evaluate(() => window.notes.restoreBackup()), true);
  assert.deepEqual(await get(seeded.id), detail);
  for (const asset of detail.attachments) {
    const expected = asset.id === seeded.lost.id ? lostName : asset.name;
    assert.deepEqual(await fs.readFile(path.join(data, asset.relativePath)), files.get(expected));
  }
  await close();
  await start(packaged);
  await resume();
  await openButton(pdf).waitFor();
  await openButton(legacyName).waitFor();
  await openButton(fallbackName).waitFor();
  await page.locator('.tiptap img').waitFor();
  await instrument();
  await verifyImageSave(detail, imageAsset, pdfAsset);
  console.log(JSON.stringify({ version, baselineVersion, legacy: true, open: true, pdfDispatchedToWindows: pdfOpened.dispatched,
    saveToDesktop: Boolean(desktopFolder), nativeSaveDialog: true, collision: true, installerConfirmations: true,
    cancel: true, restored: true, images: 'saved original PNG, JPEG, WebP, BMP, GIF and pasted PNG after restore', root }));
} catch (error) {
  if (page && !page.isClosed()) await page.screenshot({ path: path.join(root, 'failure.png') }).catch(() => {});
  throw error;
} finally {
  await close();
  for (const copy of openCopies) {
    await fs.unlink(copy).catch(() => {});
    await fs.rmdir(path.dirname(copy)).catch(() => {});
  }
  if (desktopFolder) {
    for (const name of [pdf, 'FPGA调试记录 (2).pdf', '修改后名称.pdf', word, excel, zipName, fallbackName]) {
      await fs.unlink(path.join(desktopFolder, name)).catch(() => {});
    }
    await fs.rmdir(desktopFolder).catch(() => {});
  }
}
