import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import koffi from 'koffi';

interface SaveDialogOptions {
  owner: bigint;
  name: string;
  title: string;
  filter: string;
}

function selectPath({ owner, name, title, filter }: SaveDialogOptions): string | null {
  const comdlg = koffi.load('comdlg32.dll');
  const openFileName = koffi.struct('OPENFILENAMEW', {
    lStructSize: 'uint32_t', hwndOwner: 'uintptr_t', hInstance: 'void *',
    lpstrFilter: 'void *', lpstrCustomFilter: 'void *', nMaxCustFilter: 'uint32_t', nFilterIndex: 'uint32_t',
    lpstrFile: 'void *', nMaxFile: 'uint32_t', lpstrFileTitle: 'void *', nMaxFileTitle: 'uint32_t',
    lpstrInitialDir: 'void *', lpstrTitle: 'str16', Flags: 'uint32_t', nFileOffset: 'uint16_t', nFileExtension: 'uint16_t',
    lpstrDefExt: 'void *', lCustData: 'intptr_t', lpfnHook: 'void *', lpTemplateName: 'void *',
    pvReserved: 'void *', dwReserved: 'uint32_t', FlagsEx: 'uint32_t',
  });
  const getSaveFileName = comdlg.func('__stdcall', 'GetSaveFileNameW', 'int', [koffi.pointer(openFileName)]);
  const extendedError = comdlg.func('uint32_t __stdcall CommDlgExtendedError()');
  const OFN_HIDEREADONLY = 0x00000004;
  const OFN_NOCHANGEDIR = 0x00000008;
  const OFN_PATHMUSTEXIST = 0x00000800;
  const OFN_EXPLORER = 0x00080000;
  const OFN_NODEREFERENCELINKS = 0x00100000;
  const OFN_NOTESTFILECREATE = 0x00010000;
  const OFN_DONTADDTORECENT = 0x02000000;

  const result = Buffer.alloc(32768 * 2);
  result.write(name, 'utf16le');
  // The dialog only selects a name. The attachment copy handles collisions without replacing files.
  const accepted = getSaveFileName({
    lStructSize: koffi.sizeof(openFileName), hwndOwner: owner,
    lpstrFilter: Buffer.from(filter, 'utf16le'), nFilterIndex: 1,
    lpstrFile: result, nMaxFile: result.length / 2, lpstrTitle: title,
    Flags: OFN_HIDEREADONLY | OFN_NOCHANGEDIR | OFN_PATHMUSTEXIST | OFN_EXPLORER |
      OFN_NODEREFERENCELINKS | OFN_NOTESTFILECREATE | OFN_DONTADDTORECENT,
  });
  if (accepted) return result.toString('utf16le').split('\0', 1)[0] || null;
  const error = extendedError();
  if (error) throw new Error(`无法打开${title}窗口（${error.toString(16)}）`);
  return null;
}

// The blocking Win32 call and its thread-local error both run on the dialog thread.
if (!isMainThread) parentPort!.postMessage(selectPath(workerData as SaveDialogOptions));

export function showWindowsAttachmentSaveDialog(handle: Buffer, name: string, title: string, extension?: string) {
  const owner = handle.length === 4 ? BigInt(handle.readUInt32LE()) : handle.readBigUInt64LE();
  const pattern = extension === '.jpg' || extension === '.jpeg' ? '*.jpg;*.jpeg' : `*${extension}`;
  const label = extension === '.ssj' ? '随手记文件' : extension?.slice(1).toUpperCase() + ' 图片';
  const filter = extension ? `${label} (${pattern})\0${pattern}\0\0` : '所有文件 (*.*)\0*.*\0\0';
  return new Promise<string | null>((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { owner, name, title, filter } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error(`${title}窗口意外关闭`)));
  });
}
