import { contextBridge, ipcRenderer, webUtils } from 'electron';
ipcRenderer.on('notes:decode-export-image', async (event, bytes: Uint8Array<ArrayBuffer>) => {
  const [reply] = event.ports;
  let valid = false;
  try {
    const bitmap = await createImageBitmap(new Blob([bytes]));
    valid = bitmap.width > 0 && bitmap.height > 0;
    bitmap.close();
  } catch {
    // A readable header alone does not mean the compressed pixels decode.
  } finally {
    reply.postMessage(valid);
    reply.close();
  }
});
const invoke = async (method: string, ...args: unknown[]) => {
  const result = await ipcRenderer.invoke('notes:call', method, ...args);
  if (!result.ok) throw new Error(result.error); return result.data;
};
const names = ['listImportantDays','saveImportantDay','removeImportantDay','pendingDayReminders','acknowledgeDayReminders','exportImportantDays','previewImportImportantDays','applyImportImportantDays','revealExportedFile','list','overview','create','get','save','pin','trash','restoreNote','remove','emptyTrash','trashMany','restoreMany','removeMany','undoDelete','pickFiles','importPaths','pasteImage','openAttachment','showAttachmentMenu','saveAttachmentAs','openLink','backup','restoreBackup','exportNotes','exportNativeNote','importNativeNote','info','openDataDir','importLegacy','finishInstallSetup','readClipboardText','writeClipboardText','readImageForClipboard','writeClipboardImage','showImageMenu','saveImageAs','showTextMenu','readyToClose'];
const api: Record<string, unknown> = Object.fromEntries(names.map(name => [name, (...args: unknown[]) => invoke(name, ...args)]));
api.onCloseRequested = (callback: () => void) => { const listener = () => callback(); ipcRenderer.on('notes:close', listener); return () => ipcRenderer.removeListener('notes:close', listener); };
api.onOperation = (callback: (busy: boolean) => void) => { const listener = (_event: unknown, busy: boolean) => callback(busy); ipcRenderer.on('notes:operation', listener); return () => ipcRenderer.removeListener('notes:operation', listener); };
api.pathsForFiles = (files: File[]) => files.map(file => webUtils.getPathForFile(file)).filter(Boolean);
contextBridge.exposeInMainWorld('notes', api);
