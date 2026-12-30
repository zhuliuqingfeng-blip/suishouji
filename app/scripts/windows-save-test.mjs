import assert from 'node:assert/strict';
import koffi from 'koffi';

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

function ownSaveDialog(appPid, title) {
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

export async function completeSaveDialog(page, appPid, expectedName, selected, title = '附件另存为') {
  let window, edit, initialName;
  const deadline = Date.now() + 10_000;
  const current = Buffer.alloc(1024);
  do {
    window = ownSaveDialog(appPid, title);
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

export function dismissSaveDialog(appPid, title) {
  const window = ownSaveDialog(appPid, title);
  if (window) postCommand(window, 0x0010, 0, 0);
}

// The modern Windows open picker has a different control tree. Confirm the
// preselected test path and let the caller check the actual path returned.
export async function acceptOpenDialog(appPid, title) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const window = ownSaveDialog(appPid, title);
    if (window) {
      await new Promise(resolve => setTimeout(resolve, 500));
      const current = ownSaveDialog(appPid, title);
      if (current && chooseDialogButton(current, IDOK)) return;
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('未找到测试进程的打开窗口');
}
