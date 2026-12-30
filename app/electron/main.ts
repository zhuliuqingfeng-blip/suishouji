import { app, BrowserWindow, clipboard, ClipboardItem, dialog, ipcMain, Menu, MessageChannelMain, protocol, net, shell, screen, type MenuItemConstructorOptions } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Store, imageMime } from './store.js';
import { AttachmentOpenPathError, attachmentFilename, discardDeletedAttachmentCopies, discardOpenAttachmentCopy, prepareAttachmentForOpen, pruneOpenAttachmentCopies, saveAttachmentCopy } from './attachment-files.js';
import { showWindowsAttachmentSaveDialog } from './windows-attachment-save-dialog.js';
import { createBackup, validateBackup, applyRestore, recoverInterruptedRestore, exportHtml } from './archive.js';
import { exportDocx } from './docx-export.js';
import { writeNoteExport } from './note-export.js';
import { exportNativeNote, importNativeNote, nativeNoteFilename } from './note-transfer.js';
import {buildDaysFile,serializeDaysFile,writeDaysFile,parseDaysFile,planDayImport,dayImportConflict,isLiveDataPath,MAX_DAYS_FILE_BYTES} from './important-days-transfer.js';
import type {DayFileRecord} from './important-days-transfer.js';
import type { Attachment, AttachmentMenuAction, ImageMenuAction, ClipboardRevision, NoteExportFormat, Filter, MenuPosition, NoteInput, TextMenuAction, TextMenuOptions, ImportantDayInput, DayExportResult, DayImportPreview, DayImportResult } from './shared.js';
import { windowsClipboardRevision, writeWindowsClipboardImage } from './windows-image-clipboard.js';
import { fitWindow,readWindowState,writeWindowState } from './window-state.js';
import {storageLocation} from './storage-location.js';
import {emptyData,legacyRoot,recoverLegacyImport,pendingLegacyImport,requestLegacyImport,importLegacyData,clearLegacyRequest,importWorkDir} from './legacy-import.js';
import {ensureLegacyClosed} from './windows-process.js';
import {backupBeforeVersion,rememberVersion} from './version-backup.js';
import {completeInstallerMaintenance,pendingInstallerMigration} from './installer-maintenance.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const testMode = process.env.NOTES_TEST_MODE === '1';
const metadata=JSON.parse(fs.readFileSync(path.join(here,'../package.json'),'utf8')) as {distribution?:string;installerIdentity?:{appId:string;guid:string}};
const maintenance=process.argv.includes('--installer-maintenance');
const {dataDir,distribution}=storageLocation({packaged:app.isPackaged,distribution:metadata.distribution,exe:app.getPath('exe'),localAppData:process.env.LOCALAPPDATA||path.join(app.getPath('home'),'AppData','Local'),developmentRoot:process.cwd(),testMode,testData:process.env.NOTES_DATA_DIR});
const attachmentLibrary = distribution === 'portable' ? 'portable' : dataDir;
const permanentDeleteDetails = '随手记创建且未修改的附件副本也会清理。编辑过的副本和另存的文件会保留。被其他程序占用的副本会在后续清理时重试。此操作无法撤销。';
fs.mkdirSync(dataDir, { recursive: true });
app.setPath('userData', path.join(dataDir, '.运行缓存'));
if(process.platform==='win32')app.setAppUserModelId(distribution==='installed'?'local.suishouji.desktop':'local.suishouji.desktop.portable');
protocol.registerSchemesAsPrivileged([{ scheme: 'app-asset', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);
let win: BrowserWindow | null = null, store: Store, busy = false, mayClose = false, backupWarning: string | null = null, lastBackup: string | null = null;
let pendingAttachmentOperation = Promise.resolve();
// One export location and one staged import live in the main process only; the
// renderer receives a file count, a preview summary and an opaque token.
let lastDaysExport: string | null = null, pendingDaysImport: { token: string; rows: DayFileRecord[]; createdAt: number } | null = null;
const DAYS_IMPORT_TTL=30*60*1000;
const lock = app.requestSingleInstanceLock(); if (!lock) {if(maintenance)app.exit(6);else app.quit();}
app.on('second-instance', () => { win?.show(); if (win?.isMinimized()) win.restore(); win?.focus(); });
function dateStamp() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`; }
function fileStamp() { return `${dateStamp()}-${new Date().toTimeString().slice(0,8).replaceAll(':','')}`; }
// Chromium decodes all five supported formats. Keep file paths in the main
// process and accept only a single response on a private, per-image port.
async function decodeExportImage(bytes: Buffer): Promise<boolean> {
  const { port1, port2 } = new MessageChannelMain();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<boolean>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('图片解码超时，请重试')), 30000);
      port1.once('message', event => resolve(event.data === true));
      port1.once('close', () => reject(new Error('图片解码中断，请重试')));
      port1.start();
      win!.webContents.postMessage('notes:decode-export-image', bytes, [port2]);
    });
  } finally {
    clearTimeout(timer);
    port1.close();
  }
}
function attachmentCopyRoot() {
  return distribution === 'portable' ? path.dirname(app.getPath('exe')) : app.getPath('temp');
}
function orderAttachmentOperations<T>(action: () => Promise<T>): Promise<T> {
  const next = pendingAttachmentOperation.then(action);
  pendingAttachmentOperation = next.then(() => undefined, () => undefined);
  return next;
}
async function exclusive<T>(action: () => Promise<T>): Promise<T> {
  if (busy) throw new Error('正在处理数据，请稍候'); busy = true; win?.webContents.send('notes:operation', true);
  try { return await action(); } finally { busy = false; win?.webContents.send('notes:operation', false); }
}
function removePermanently(ids: string[]) {
  return orderAttachmentOperations(() => exclusive(async () => {
    const attachmentsByNote = new Map(ids.map(id => [id, store.get(id).attachments.filter(attachment => attachment.kind === 'file')]));
    const result = store.removeMany(ids);
    const attachmentIds = new Set(result.succeeded.flatMap(id => attachmentsByNote.get(id)!.map(attachment => attachment.id)));
    try {
      const pending = await discardDeletedAttachmentCopies(attachmentCopyRoot(), attachmentLibrary, attachmentIds);
      if (pending) result.warnings!.push('部分未修改的附件副本仍在占用或暂时无法删除，随手记会在后续清理时重试。');
    } catch {
      result.warnings!.push('暂时无法检查已删除记录的附件副本，随手记会在后续清理时重试。');
    }
    return result;
  }));
}
async function dailyBackup() {
  const directory = path.join(dataDir, '自动备份'); await fsp.mkdir(directory, { recursive: true });
  const archives = (await fsp.readdir(directory)).filter(n => /^自动备份-\d{4}-\d{2}-\d{2}\.zip$/.test(n)).sort();
  const file = `自动备份-${dateStamp()}.zip`;
  if (!archives.includes(file)) { await createBackup(store, path.join(directory, file)); archives.push(file); }
  for (const name of archives.sort().slice(0, -7)) await fsp.rm(path.join(directory, name));
  lastBackup = (await fsp.stat(path.join(directory,file))).mtime.toISOString();
}
function popupMenu<T>(position: MenuPosition, template: (choose: (action: T) => void) => MenuItemConstructorOptions[]) {
  return new Promise<T | null>(resolve => {
    if (!win || !position) throw new Error('无法打开菜单');
    const [width, height] = win.getContentSize();
    Menu.buildFromTemplate(template(resolve)).popup({ window: win,
      x: Math.max(0, Math.min(width - 1, Math.round(position.x) || 0)),
      y: Math.max(0, Math.min(height - 1, Math.round(position.y) || 0)),
      callback: () => resolve(null) });
  });
}

async function saveAssetAs(id: string, kind: Attachment['kind']) {
  const attachment = store.attachment(id);
  const image = kind === 'image';
  if (attachment.kind !== kind) throw new Error(image ? '此操作仅用于手记图片' : '此操作仅用于普通文件附件');
  const source = store.assetPath(attachment);
  const label = image ? '图片' : '附件';
  if (!fs.existsSync(source)) throw new Error(image ? '原图已丢失，可尝试从备份恢复' : '附件文件已丢失，可尝试从备份恢复');

  // Preserve the stored format, including animated frames and metadata. A new
  // name can contain dots, and .jpg and .jpeg describe the same format.
  const imageExt = image ? path.extname(source).toLowerCase() : undefined;
  if (imageExt && !imageMime[imageExt]) throw new Error('无法识别原图格式');
  const withOriginalFormat = (file: string) =>
    imageExt && imageMime[path.extname(file).toLowerCase()] !== imageMime[imageExt] ? file + imageExt : file;
  const name = withOriginalFormat(attachmentFilename(attachment));
  const title = label + '另存为';
  const picked = process.platform === 'win32'
    ? await showWindowsAttachmentSaveDialog(win!.getNativeWindowHandle(), name, title, imageExt)
    : await dialog.showSaveDialog(win!, { title, defaultPath: name, buttonLabel: '保存副本' })
      .then(result => result.canceled ? null : result.filePath);
  if (!picked) return null;
  const destination = image ? withOriginalFormat(picked) : path.extname(picked) ? picked : picked + path.extname(name);
  try { return await saveAttachmentCopy(source, destination, dataDir); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') throw new Error(`无法在所选位置保存${label}，请选择可写入的文件夹`);
    if (code === 'ENOSPC') throw new Error('所选位置空间不足，请换一个位置后重试');
    if (code === 'ENOENT') throw new Error(`${label}或所选文件夹已不存在，请刷新后重试`);
    if (code) throw new Error(`无法保存${label}，请检查所选位置后重试`);
    throw error;
  }
}

const methods: Record<string, (...args: any[]) => unknown> = {
  listImportantDays:()=>store.listImportantDays(),saveImportantDay:(input:ImportantDayInput)=>store.saveImportantDay(input),
  removeImportantDay:(id:string)=>store.removeImportantDay(id),pendingDayReminders:()=>store.pendingDayReminders(),
  acknowledgeDayReminders:(keys:string[])=>store.acknowledgeDayReminders(keys),
  exportImportantDays: async (): Promise<DayExportResult|null> => {
    const entries=store.listImportantDays();
    if(!entries.length)throw new Error('还没有重要日子可以导出');
    const picked=await dialog.showSaveDialog(win!,{title:'导出重要日子',defaultPath:`随手记重要日子-${fileStamp()}.json`,filters:[{name:'随手记重要日子',extensions:['json']}]});
    if(picked.canceled||!picked.filePath)return null;
    const destination=path.resolve(picked.filePath);
    if(isLiveDataPath(dataDir,destination))throw new Error('请选择一个单独的保存位置，避免覆盖正在使用的数据文件');
    const reminders=new Map(entries.map(entry=>[entry.id,store.dayReminders(entry.id)]));
    await writeDaysFile(destination,serializeDaysFile(buildDaysFile(entries,reminders)));
    lastDaysExport=destination;
    return {path:destination,count:entries.length};
  },
  revealExportedFile: () => {
    if(!lastDaysExport)throw new Error('还没有导出过重要日子');
    shell.showItemInFolder(lastDaysExport);
  },
  previewImportImportantDays: async (): Promise<DayImportPreview|null> => {
    const picked=await dialog.showOpenDialog(win!,{title:'导入重要日子',filters:[{name:'随手记重要日子',extensions:['json']},{name:'全部文件',extensions:['*']}],properties:['openFile']});
    if(picked.canceled||!picked.filePaths.length)return null;
    const file=path.resolve(picked.filePaths[0]),info=await fsp.stat(file);
    if(!info.isFile())throw new Error('请选择重要日子的文件');
    if(info.size>MAX_DAYS_FILE_BYTES)throw new Error('文件过大，不是随手记的重要日子导出文件');
    const parsed=parseDaysFile(await fsp.readFile(file,'utf8'));
    // A staged file holds up to 20 MB of rows; only one may be pending at a time.
    pendingDaysImport=null;
    const plan=planDayImport(store.listImportantDays(),parsed.rows),token=randomUUID();
    pendingDaysImport={token,rows:parsed.rows,createdAt:Date.now()};
    return {token,fileName:path.basename(file),exportedAt:parsed.exportedAt,total:parsed.rows.length,
      added:plan.added.length,duplicates:plan.duplicates,conflicts:plan.conflicts.map(({local,incoming})=>dayImportConflict(local,incoming))};
  },
  applyImportImportantDays: async (token:string,conflict:'local'|'incoming'): Promise<DayImportResult> => {
    const pending=pendingDaysImport;
    // Merge only: existing days are never deleted, and a staged file expires.
    if(!pending||pending.token!==token)throw new Error('导入内容已失效，请重新选择文件');
    if(Date.now()-pending.createdAt>DAYS_IMPORT_TTL)throw new Error('导入内容已过期，请重新选择文件');
    if(conflict!=='local'&&conflict!=='incoming')throw new Error('请选择冲突日子的处理方式');
    const result=await exclusive(async()=>store.importImportantDays(pending.rows,conflict));
    pendingDaysImport=null;
    return result;
  },
  list: (f: Filter) => store.list(f), overview: () => store.overview(), create: () => store.create(), get: (id: string) => store.get(id), save: (input: NoteInput) => store.save(input),
  pin: (id: string, pinned: boolean) => store.pin(id, pinned), trash: (id: string) => store.trash(id), restoreNote: (id: string) => store.restore(id),
  trashMany: async (ids:string[])=>{
    const unique=store.validateBatch(ids,false);
    if(unique.length>1){const answer=await dialog.showMessageBox(win!,{type:'question',title:'删除所选记录',message:`将 ${unique.length} 条记录移到回收站？`,detail:'删除后可立即撤销，也可从回收站恢复。',buttons:['取消','移到回收站'],defaultId:0,cancelId:0});if(answer.response!==1)return {succeeded:[],failed:[],cancelled:true};}
    return store.trashMany(unique);
  },
  restoreMany:(ids:string[])=>store.restoreMany(ids),undoDelete:(token:string)=>store.undoDelete(token),
  removeMany:async(ids:string[])=>{
    const unique=store.validateBatch(ids,true);const answer=await dialog.showMessageBox(win!,{type:'warning',title:'永久删除所选记录',message:`永久删除 ${unique.length} 条记录及其附件？`,detail:permanentDeleteDetails,buttons:['取消','永久删除'],defaultId:0,cancelId:0});
    return answer.response===1?removePermanently(unique):{succeeded:[],failed:[],cancelled:true};
  },
  remove: async (id: string) => {
    const answer = await dialog.showMessageBox(win!, { type: 'warning', title: '永久删除', message: '永久删除这条记录和它的附件？', detail: permanentDeleteDetails, buttons: ['取消', '永久删除'], defaultId: 0, cancelId: 0 });
    if (answer.response !== 1) return { succeeded: [], failed: [], cancelled: true };
    const result = await removePermanently([id]);
    if (result.failed.length) throw new Error(result.failed[0].error);
    return result;
  },
  emptyTrash: async () => {
    const notes = store.list({ trash: true }); if (!notes.length) return { succeeded: [], failed: [] };
    const answer = await dialog.showMessageBox(win!, { type: 'warning', title: '清空回收站', message: `永久删除回收站中的 ${notes.length} 条记录及附件？`, detail: permanentDeleteDetails, buttons: ['取消', '清空回收站'], defaultId: 0, cancelId: 0 });
    return answer.response === 1 ? removePermanently(notes.map(note => note.id)) : { succeeded: [], failed: [], cancelled: true };
  },
  pickFiles: async (noteId: string) => {
    const picked = await dialog.showOpenDialog(win!, { title: '添加图片或附件', properties: ['openFile', 'multiSelections'] });
    if (picked.canceled) return []; return store.addFiles(noteId, picked.filePaths);
  },
  importPaths: (noteId: string, files: string[]) => store.addFiles(noteId, files),
  pasteImage: (noteId: string, bytes: Uint8Array, mime: string) => store.addImage(noteId, bytes, mime),
  openAttachment: (id: string) => orderAttachmentOperations(async () => {
    if (busy) throw new Error('正在处理数据，请稍候再试');
    const attachment = store.attachment(id), source = store.assetPath(attachment);
    if (!fs.existsSync(source)) throw new Error('附件文件已丢失，可尝试从备份恢复');
    const name = attachment.kind === 'file' ? attachmentFilename(attachment) : attachment.name;
    const executable = /\.(exe|com|bat|cmd|ps1|vbs|js|msi|scr|lnk|url|hta|reg|jse|vbe|wsf|wsh|pif|cpl|msp|appref-ms|application|appinstaller)$/i;
    if (executable.test(name) || executable.test(source)) {
      const answer = await dialog.showMessageBox(win!, { type: 'question', message: `打开可执行附件“${name}”？`, buttons: ['取消', '打开'], defaultId: 0, cancelId: 0 });
      if (answer.response !== 1) return;
    }
    let file = source;
    if (attachment.kind === 'file') {
      try { file = await prepareAttachmentForOpen(source, name, attachmentCopyRoot(), { attachmentId: id, library: attachmentLibrary }); }
      catch (error) {
        if (error instanceof AttachmentOpenPathError) throw error;
        if (distribution === 'portable') throw new Error('无法在免安装版文件夹创建附件副本。请确认该文件夹可写，或使用附件菜单的「另存为」。');
        throw new Error('无法准备附件副本，请检查临时文件夹是否可写后重试');
      }
    }
    try {
      const error = await shell.openPath(file);
      if (error) throw new Error(error);
    } catch (error) {
      if (file === source) throw new Error(`无法打开附件：${error instanceof Error ? error.message : String(error)}`);
      await discardOpenAttachmentCopy(path.dirname(file));
      throw new Error(`无法打开“${name}”，请检查 Windows 是否已设置能打开此类文件的默认应用`);
    }
  }),
  showAttachmentMenu: (position: MenuPosition) => popupMenu<AttachmentMenuAction>(position, choose => [
    { label: '打开临时副本', click: () => choose('open') },
    { label: '另存为', click: () => choose('saveAs') },
  ]),
  saveAttachmentAs: (id: string) => saveAssetAs(id, 'file'),
  saveImageAs: (id: string) => saveAssetAs(id, 'image'),
  openLink: async (url: string) => { if (!/^https?:\/\//i.test(url)) throw new Error('只支持打开 http 或 https 网页链接'); await shell.openExternal(url); },
  backup: async () => {
    const picked = await dialog.showSaveDialog(win!, { title: '备份全部记录', defaultPath: `随手记备份-${fileStamp()}.zip`, filters: [{ name: '随手记备份', extensions: ['zip'] }] });
    if (picked.canceled || !picked.filePath) return null;
    // Same guard as the important-days export, including case variants.
    if (isLiveDataPath(dataDir, path.resolve(picked.filePath))) throw new Error('请选择一个单独的备份位置，避免覆盖正在使用的数据文件');
    await exclusive(() => createBackup(store, picked.filePath!)); lastBackup = new Date().toISOString(); return picked.filePath;
  },
  restoreBackup: async () => {
    const picked = await dialog.showOpenDialog(win!, { title: '选择随手记备份', filters: [{ name: '随手记备份', extensions: ['zip'] }], properties: ['openFile'] });
    if (picked.canceled) return false;
    return exclusive(async () => {
      const backup = await validateBackup(picked.filePaths[0]);
      try {
        const answer = await dialog.showMessageBox(win!, { type: 'question', title: '恢复备份', message: `恢复备份中的 ${backup.count} 条手记和 ${backup.dayCount} 个重要日子？`, detail: `备份时间：${new Date(backup.createdAt).toLocaleString('zh-CN')}\n当前资料会先完整备份，再替换为所选备份。`, buttons: ['取消', '备份当前数据并恢复'], defaultId: 0, cancelId: 0 });
        if (answer.response !== 1) return false;
        const dir = path.join(dataDir, '恢复前备份'); await fsp.mkdir(dir, { recursive: true }); await createBackup(store, path.join(dir, `恢复前-${fileStamp()}.zip`));
        applyRestore(store, backup.stage); return true;
      } finally { await fsp.rm(backup.stage, { recursive: true, force: true }); }
    });
  },
  exportNativeNote: async (id: string) => {
    const name = nativeNoteFilename(store.get(id).note);
    const title = '导出手记文件';
    const file = process.platform === 'win32'
      ? await showWindowsAttachmentSaveDialog(win!.getNativeWindowHandle(), name, title, '.ssj')
      : await dialog.showSaveDialog(win!, { title, defaultPath: name, filters: [{ name: '随手记文件', extensions: ['ssj'] }] })
        .then(result => result.canceled ? null : result.filePath);
    if (!file) return null;
    return exclusive(async () => {
      try { return await exportNativeNote(store, id, file); }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOSPC') throw new Error('空间不足，请检查本机和保存位置的可用空间');
        if (code) throw new Error('无法导出手记，请检查图片、附件和保存位置后重试');
        throw error;
      }
    });
  },
  importNativeNote: async () => {
    const picked = await dialog.showOpenDialog(win!, {
      title: '导入手记', buttonLabel: '下一步', filters: [{ name: '随手记文件', extensions: ['ssj'] }], properties: ['openFile'],
    });
    if (picked.canceled || !picked.filePaths[0]) return null;
    return exclusive(() => importNativeNote(store, picked.filePaths[0], async preview => {
      const counts = [`${preview.images} 张图片`, `${preview.files} 个附件`, `${preview.tags} 个标签`].join(' · ');
      const title = preview.title.length > 70 ? preview.title.slice(0, 70) + '…' : preview.title;
      const answer = await dialog.showMessageBox(win!, {
        type: 'question', title: '导入手记', message: `导入「${title}」？`,
        detail: counts + '\n\n将新建一条可编辑的手记。同名手记也会保留。\n请只打开来源可信的附件。',
        buttons: ['取消', '导入为新手记'], defaultId: 1, cancelId: 0,
      });
      return answer.response === 1;
    }));
  },
  exportNotes: async (id?: string, format: NoteExportFormat = 'html') => {
    if (format !== 'docx' && format !== 'html') throw new Error('请选择 Word 或网页格式');
    if (format === 'docx' && !id) throw new Error('DOCX 导出目前只支持单条记录');
    const picked = await dialog.showOpenDialog(win!, {
      title: format === 'docx' ? '选择 Word 文档和附件的保存位置' : '选择网页和附件的保存位置',
      buttonLabel: '导出到此处', properties: ['openDirectory', 'createDirectory']
    });
    if (picked.canceled || !picked.filePaths[0]) return null;
    const destination = await exclusive(async () => {
      try {
        const parent = await fsp.realpath(picked.filePaths[0]);
        const base = path.join(parent, `随手记导出-${fileStamp()}`);
        if (isLiveDataPath(await fsp.realpath(dataDir), base)) throw new Error('请在随手记的附件和缓存目录外选择导出位置');
        return await writeNoteExport(base, (folder, finalFolder) => format === 'docx' && id
          ? exportDocx(store, folder, id, decodeExportImage, finalFolder)
          : exportHtml(store, folder, id, finalFolder));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'EACCES' || code === 'EPERM') throw new Error('无法写入所选文件夹，请换一个有写入权限的位置');
        if (code === 'ENOSPC') throw new Error('导出位置空间不足，请换一个位置');
        if (code === 'ENAMETOOLONG') throw new Error('文件路径过长，请选择层级更浅的文件夹');
        throw error;
      }
    });
    const openError = await shell.openPath(destination).catch(() => 'failed');
    if (openError) throw new Error(`已导出，但无法自动打开文件夹。文件保存在 ${destination}`);
    return destination;
  },
  info: () => ({ dataDir, version: app.getVersion(), lastBackup, backupWarning, distribution, needsSetup:distribution==='installed'&&!fs.existsSync(path.join(dataDir,'.安装引导完成'))&&emptyData(dataDir) }),
  finishInstallSetup: () => { fs.writeFileSync(path.join(dataDir,'.安装引导完成'),'1'); },
  importLegacy: async () => {
    if(distribution!=='installed')throw new Error('请在安装版中使用这个入口');
    if(!emptyData(dataDir))throw new Error('当前已有手记或重要日子。为避免覆盖，请使用“从备份恢复”来替换资料');
    const picked=await dialog.showOpenDialog(win!,{title:'选择旧版软件文件夹或“我的数据”',properties:['openDirectory']});
    if(picked.canceled)return false;
    const source=legacyRoot(picked.filePaths[0],dataDir);await ensureLegacyClosed(source.root);
    const answer=await dialog.showMessageBox(win!,{type:'question',title:'从免安装版继续使用',message:`导入 ${source.notes} 条手记、${source.days} 个重要日子？`,detail:`回收站中的 ${source.trash} 条手记、图片附件、已有备份和布局设置也会保留。\n\n${source.root}\n\n会先建立并校验备份，再重新打开安装版。旧版数据不会删除；两种版本今后的修改各自独立。`,buttons:['取消','备份并导入'],defaultId:1,cancelId:0});
    if(answer.response!==1)return false;
    requestLegacyImport(dataDir,source.root);
    setTimeout(()=>{mayClose=true;app.relaunch();app.quit();},200);return true;
  },
  openDataDir: async () => { const error = await shell.openPath(dataDir); if (error) throw new Error('无法打开数据文件夹：' + error); },
  readClipboardText: () => clipboard.readText(),
  writeClipboardText: (text: string) => {
    if (typeof text !== 'string') throw new Error('复制内容必须是文字');
    return clipboard.writeText(text);
  },
  readImageForClipboard: async (id: string) => {
    let revision: ClipboardRevision | null = null;
    try { if (process.platform === 'win32') revision = windowsClipboardRevision(); }
    catch { throw new Error('无法读取系统剪贴板，请重试'); }
    try {
      if (typeof id !== 'string') throw new Error();
      const asset = store.attachment(id);
      if (asset.kind !== 'image') throw new Error();
      return { bytes: await fsp.readFile(store.assetPath(asset)), revision };
    } catch { throw new Error('无法读取原图，可尝试从备份恢复'); }
  },
  writeClipboardImage: async (png: Uint8Array, revision: ClipboardRevision | null) => {
    if (!(png instanceof Uint8Array) || !png.byteLength) throw new Error('图片无法复制，可尝试从备份恢复原图');
    try {
      if (process.platform === 'win32') {
        if (!win || !revision || !Number.isInteger(revision.sequence) || (revision.owner !== null && typeof revision.owner !== 'bigint'))
          throw new Error('Missing clipboard revision or window');
        return writeWindowsClipboardImage(win.getNativeWindowHandle(), revision, Buffer.from(png.buffer, png.byteOffset, png.byteLength));
      }
      const image = new Blob([new Uint8Array(png)], { type: 'image/png' });
      await clipboard.write([new ClipboardItem({ 'image/png': image })]);
      return true;
    }
    catch { throw new Error('无法写入系统剪贴板，请重试'); }
  },
  showImageMenu: (position: MenuPosition) => popupMenu<ImageMenuAction>(position, choose => [
    { label: '复制图片', click: () => choose('copy') },
    { label: '图片另存为', click: () => choose('saveAs') },
  ]),
  showTextMenu: (options: TextMenuOptions) => popupMenu<TextMenuAction>(options, choose => {
    if (!['context','toolbar'].includes(options.mode)) throw new Error('无法打开文字菜单');
    const item = (label: string, action: TextMenuAction, enabled: boolean, accelerator?: string): MenuItemConstructorOptions =>
      ({ label, enabled, accelerator, registerAccelerator: false, click: () => choose(action) });
    return options.mode === 'context' ? [
      { role: 'cut', label: '剪切', enabled: options.editable && options.hasSelection },
      { role: 'copy', label: '复制', enabled: options.hasSelection },
      item('复制为纯文本', 'copyPlain', options.hasText, 'CommandOrControl+Shift+C'),
      { type: 'separator' },
      { role: 'paste', label: '粘贴', enabled: options.editable },
      item('粘贴为纯文本', 'pastePlain', options.editable, 'CommandOrControl+Shift+V'),
      { type: 'separator' }, { role: 'selectAll', label: '全选' }
    ] : [
      item('复制为纯文本', 'copyPlain', options.hasText, 'CommandOrControl+Shift+C'),
      item('粘贴为纯文本', 'pastePlain', options.editable, 'CommandOrControl+Shift+V'),
      { type: 'separator' }, item('复制全文为纯文本', 'copyAllPlain', true)
    ];
  }),
  readyToClose: () => { if (!busy) { mayClose = true; win?.close(); } }
};

async function start() {
  if(distribution==='installed'){
    if(pendingInstallerMigration(dataDir))await finishInstallation();
    recoverLegacyImport(dataDir);
    const source=pendingLegacyImport(dataDir);
    if(source){
      try{await importLegacyData(dataDir,source,{ensureClosed:ensureLegacyClosed});fs.writeFileSync(path.join(dataDir,'.安装引导完成'),'1');}
      catch(error){clearLegacyRequest(dataDir);await dialog.showMessageBox({type:'error',title:'旧版导入未完成',message:error instanceof Error?error.message:String(error),detail:'旧版原件和现有安装版资料已保留。可以在“数据与设置”中重新导入。',buttons:['知道了']});}
    }
  }
  recoverInterruptedRestore(dataDir);
  if(distribution==='installed')await backupBeforeVersion(dataDir,app.getVersion());
  store = new Store(dataDir);
  if(distribution==='installed')rememberVersion(dataDir,app.getVersion());
  try { if (!testMode) await dailyBackup(); } catch (error) { backupWarning = `自动备份未完成：${error instanceof Error ? error.message : error}`; }
  protocol.handle('app-asset', request => {
    try { const url = new URL(request.url); if (url.hostname !== 'media') return new Response('', { status: 403 });
      const a = store.attachment(url.pathname.slice(1)); if (a.kind !== 'image') return new Response('', { status: 403 });
      return net.fetch(pathToFileURL(store.assetPath(a)).toString());
    } catch { return new Response('', { status: 404 }); }
  });
  ipcMain.handle('notes:call', async (event, method: string, ...args: unknown[]) => {
    try {
      if (event.sender !== win?.webContents || event.senderFrame !== win?.webContents.mainFrame || !Object.hasOwn(methods, method)) throw new Error('不支持的操作');
      if (busy && !['info','readyToClose'].includes(method)) throw new Error('正在处理数据，请稍候再试');
      return { ok: true, data: await methods[method](...args) };
    } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  });
  const preferences=path.join(app.getPath('userData'),'window-state.json');
  const state=fitWindow(readWindowState(preferences),screen.getAllDisplays().map(d=>d.workArea));
  const area=screen.getDisplayMatching(state).workArea;
  win = new BrowserWindow({ ...state, minWidth: Math.min(920,area.width), minHeight: Math.min(650,area.height), title: distribution==='portable'?'随手记 · 免安装版':'随手记', backgroundColor: '#fffefa', autoHideMenuBar: true, show: false,
    icon: path.join(here, '../assets/icon.ico'),
    webPreferences: { preload: path.join(here, 'preload.cjs'), contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false } });
  win.setMenu(null);
  let windowTimer:ReturnType<typeof setTimeout>|undefined;
  const remember=()=>{if(win&&!win.isDestroyed())writeWindowState(preferences,{...win.getNormalBounds(),maximized:win.isMaximized()});};
  const schedule=()=>{if(windowTimer)clearTimeout(windowTimer);windowTimer=setTimeout(remember,300);};
  win.on('resize',schedule);win.on('move',schedule);win.on('maximize',schedule);win.on('unmaximize',schedule);win.on('close',remember);
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
  win.webContents.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  win.webContents.session.webRequest.onBeforeRequest((details, callback) => {
    const localDev = !app.isPackaged && /^https?:\/\/127\.0\.0\.1:5173\//.test(details.url);
    callback({ cancel: /^https?:/i.test(details.url) && !localDev });
  });
  win.on('close', event => { if (!mayClose) { event.preventDefault(); if (busy) dialog.showMessageBox(win!, { message: '正在处理数据，请完成后再关闭。', buttons: ['知道了'] }); else win?.webContents.send('notes:close'); } });
  win.once('ready-to-show', () => {
    // Apply bounds after Windows has created its DPI-scaled frame; constructor
    // dimensions can otherwise grow by a few pixels on every restart.
    win?.setBounds({x:state.x,y:state.y,width:state.width,height:state.height});
    if(state.maximized)win?.maximize();win?.show();
  });
  if (!app.isPackaged && process.env.VITE_DEV_SERVER_URL) await win.loadURL(process.env.VITE_DEV_SERVER_URL); else await win.loadFile(path.join(here, '../dist/index.html'));
  if (distribution === 'development') win.setTitle('随手记 · 开发预览（资料独立）');
  const pruneAttachments = () => {
    if (busy) return;
    void pruneOpenAttachmentCopies(attachmentCopyRoot(), Date.now(), owner =>
      !busy && owner.library === attachmentLibrary && !store.hasAttachment(owner.attachmentId)).catch(() => undefined);
  };
  pruneAttachments();
  setInterval(pruneAttachments, 24 * 60 * 60 * 1000).unref();
  // If the UI cannot start, provide a native exit path instead of trapping the window.
  win.webContents.on('render-process-gone', () => { mayClose = true; dialog.showErrorBox('界面异常', '界面意外关闭。已保存的数据仍在本地，请重新打开随手记。'); win?.close(); });
}
async function finishInstallation(){
  return completeInstallerMaintenance({dataDir,programDir:path.dirname(app.getPath('exe')),version:app.getVersion(),appId:metadata.installerIdentity?.appId??'local.suishouji.desktop',guid:metadata.installerIdentity?.guid??'42be8a92-8942-4f4c-9e2c-90bd703acc4c'});
}
if(lock&&maintenance){
  app.whenReady().then(async()=>{if(distribution!=='installed')throw new Error('安装维护仅适用于正式安装版');await finishInstallation();app.exit(0);}).catch(error=>{
    try{fs.mkdirSync(importWorkDir(dataDir),{recursive:true});fs.writeFileSync(path.join(importWorkDir(dataDir),'installer-error.txt'),error instanceof Error?error.message:String(error));}catch{}
    app.exit(5);
  });
}else if (lock) app.whenReady().then(start).catch(error => { dialog.showErrorBox('随手记无法启动', `原有数据不会被清除。\n${error instanceof Error ? error.message : error}\n\n数据位置：${dataDir}`); app.exit(1); });
app.on('window-all-closed', () => { try { store?.close(); } catch {} app.quit(); });
