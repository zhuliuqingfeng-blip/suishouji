import type { Attachment } from './shared.js';

export function attachmentExtension(name: string) {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot + 1) : '';
}

export function attachmentDisplayName(attachment: Attachment): string {
  const storedName = attachment.relativePath.split('/').at(-1) ?? '';
  const extension = /\.[a-z0-9]{1,10}$/i.exec(storedName)?.[0] ?? '';
  const original = attachment.name;
  const lower = original?.toLowerCase();
  if (original?.trim() && lower !== storedName.toLowerCase() && lower !== attachment.id.toLowerCase()) {
    return original;
  }
  return `未命名附件${extension}`;
}
