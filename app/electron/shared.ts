export interface RichNode { type?: string; text?: string; attrs?: Record<string, unknown>; marks?: { type: string; attrs?: Record<string, unknown> }[]; content?: RichNode[] }
export interface Attachment { id: string; noteId: string; name: string; mime: string; size: number; kind: 'image' | 'file'; relativePath: string }
export interface Note {
  id: string; title: string; document: RichNode; plainText: string; tags: string[];
  createdAt: string; updatedAt: string; pinned: boolean; deletedAt: string | null;
}
export interface NoteInput { id: string; title: string; document: RichNode; tags: string[] }
export interface NoteSummary extends Omit<Note, 'document'> { attachmentCount: number }
export interface NoteDetail { note: Note; attachments: Attachment[] }
export type SortOrder = 'updated' | 'created' | 'title';
export interface Filter { query?: string; tag?: string; trash?: boolean; sort?: SortOrder }
export interface BatchResult { succeeded: string[]; failed: { id: string; error: string }[]; cancelled?: boolean; warnings?: string[]; undo?: { token: string; expiresAt: number } }
export interface Overview { active: number; trash: number; tags: { name: string; count: number }[] }
export interface AppInfo { dataDir: string; version: string; lastBackup: string | null; backupWarning: string | null; distribution: 'installed'|'portable'|'development'|'test'; needsSetup: boolean }
export interface ImportantDayInput {
  id?: string; name: string; calendar: 'solar' | 'lunar'; year: number | null; month: number; day: number;
  isLeapMonth: boolean;
  yearly: boolean; reminderDays: number; note: string;
}
export interface ImportantDay extends ImportantDayInput { id: string; createdAt: string; updatedAt: string }
export interface DayReminder { key: string; dayId: string; occurrence: string; stage: 'advance' | 'today' }
export interface DayExportResult { path: string; count: number }
export interface DayImportDifference { field: string; label: string; local: string; incoming: string }
export interface DayImportConflict { title: string; differences: DayImportDifference[] }
export interface DayImportPreview {
  token: string; fileName: string; exportedAt: string | null; total: number;
  added: number; duplicates: number; conflicts: DayImportConflict[];
}
export interface DayImportResult { added: number; updated: number; skipped: number; keptLocal: number }
export type Result<T> = { ok: true; data: T } | { ok: false; error: string };
export type TextMenuAction = 'copyPlain' | 'pastePlain' | 'copyAllPlain';
export type AttachmentMenuAction = 'open' | 'saveAs';
export type ImageMenuAction = 'copy' | 'saveAs';
export type NoteExportFormat = 'html' | 'docx';
export interface SavedAttachment { name: string; renamed: boolean }
export interface MenuPosition { x: number; y: number }
export interface ClipboardRevision { sequence: number; owner: bigint | null }
export interface TextMenuOptions extends MenuPosition { mode: 'context' | 'toolbar'; hasSelection: boolean; hasText: boolean; editable: boolean }
export interface NotesAPI {
  listImportantDays(): Promise<ImportantDay[]>; saveImportantDay(input: ImportantDayInput): Promise<ImportantDay>;
  removeImportantDay(id: string): Promise<void>; pendingDayReminders(): Promise<DayReminder[]>;
  acknowledgeDayReminders(keys: string[]): Promise<void>;
  exportImportantDays(): Promise<DayExportResult | null>;
  previewImportImportantDays(): Promise<DayImportPreview | null>;
  applyImportImportantDays(token: string, conflict: 'local' | 'incoming'): Promise<DayImportResult>;
  revealExportedFile(): Promise<void>;
  list(filter: Filter): Promise<NoteSummary[]>; overview(): Promise<Overview>;
  create(): Promise<NoteDetail>; get(id: string): Promise<NoteDetail>; save(input: NoteInput): Promise<Note>;
  pin(id: string, pinned: boolean): Promise<void>; trash(id: string): Promise<void>; restoreNote(id: string): Promise<void>;
  remove(id: string): Promise<BatchResult>; emptyTrash(): Promise<BatchResult>;
  trashMany(ids: string[]): Promise<BatchResult>; restoreMany(ids: string[]): Promise<BatchResult>;
  removeMany(ids: string[]): Promise<BatchResult>; undoDelete(token: string): Promise<BatchResult>;
  pickFiles(noteId: string): Promise<Attachment[]>;
  importPaths(noteId: string, paths: string[]): Promise<Attachment[]>;
  pasteImage(noteId: string, bytes: Uint8Array, mime: string): Promise<Attachment>;
  openAttachment(id: string): Promise<void>; openLink(url: string): Promise<void>;
  showAttachmentMenu(position: MenuPosition): Promise<AttachmentMenuAction | null>;
  saveAttachmentAs(id: string): Promise<SavedAttachment | null>;
  backup(): Promise<string | null>; restoreBackup(): Promise<boolean>;
  exportNotes(id?: string, format?: NoteExportFormat): Promise<string | null>;
  exportNativeNote(id: string): Promise<SavedAttachment | null>;
  importNativeNote(): Promise<NoteDetail | null>;
  info(): Promise<AppInfo>; openDataDir(): Promise<void>;
  importLegacy(): Promise<boolean>; finishInstallSetup(): Promise<void>;
  readClipboardText(): Promise<string>; writeClipboardText(text: string): Promise<void>;
  readImageForClipboard(id: string): Promise<{bytes: Uint8Array; revision: ClipboardRevision | null}>;
  writeClipboardImage(png: Uint8Array, revision: ClipboardRevision | null): Promise<boolean>;
  showImageMenu(position: MenuPosition): Promise<ImageMenuAction | null>;
  saveImageAs(id: string): Promise<SavedAttachment | null>;
  showTextMenu(options: TextMenuOptions): Promise<TextMenuAction | null>;
  readyToClose(): Promise<void>; onCloseRequested(callback: () => void): () => void;
  onOperation(callback: (busy: boolean) => void): () => void;
  pathsForFiles(files: File[]): string[];
}
