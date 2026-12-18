import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { attachmentFilename, saveAttachmentCopy } from './attachment-files.js';
import { displayTitle, type Store } from './store.js';
import type { Attachment, RichNode } from './shared.js';

const header = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const word = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const drawing = 'http://schemas.openxmlformats.org/drawingml/2006';
const extensions: Record<string, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'image/bmp': 'bmp'
};
const entities: Record<string, string> = { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&apos;' };
const escape = (s: string) => s.replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '\uFFFD')
  .replace(/[&<>"']/g, c => entities[c]);

interface Picture {
  source: string;
  name: string;
  media: string;
  rid: string;
  width: number;
  height: number;
}

interface RenderState {
  images: Map<string, Picture>;
  links: Map<string, string>;
  drawingId: number;
}

function imageSize(b: Buffer, mime: string) {
  if (mime === 'image/png' && b.length >= 24 && b.readUInt32BE(0) === 0x89504e47)
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (mime === 'image/gif' && b.length >= 10 && b.toString('ascii', 0, 3) === 'GIF')
    return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (mime === 'image/bmp' && b.length >= 26 && b.toString('ascii', 0, 2) === 'BM')
    return { width: b.readInt32LE(18), height: Math.abs(b.readInt32LE(22)) };
  if (mime === 'image/webp' && b.length >= 30 && b.toString('ascii', 8, 12) === 'WEBP') {
    const format = b.toString('ascii', 12, 16);
    if (format === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (format === 'VP8L') return { width: 1 + (b.readUInt16LE(21) & 16383), height: 1 + (b.readUInt32LE(21) >>> 14 & 16383) };
    if (format === 'VP8 ') return { width: b.readUInt16LE(26) & 16383, height: b.readUInt16LE(28) & 16383 };
  }
  if (mime === 'image/jpeg' && b.length > 4 && b.readUInt16BE(0) === 0xffd8) {
    for (let i = 2; i + 9 < b.length;) {
      if (b[i++] !== 0xff || b[i] === 0xff) continue;
      const marker = b[i++];
      if (marker === 0xd9 || marker === 0xda) break;
      const size = b.readUInt16BE(i);
      if (size < 2 || i + size > b.length) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
        return { width: b.readUInt16BE(i + 5), height: b.readUInt16BE(i + 3) };
      i += size;
    }
  }
}

function inline(node: RichNode, state: RenderState): string {
  if (node.type === 'hardBreak') return '<w:r><w:br/></w:r>';
  if (node.type === 'image') {
    const picture = state.images.get(String(node.attrs?.assetId));
    if (!picture) throw new Error('正文中有图片缺失，请检查原记录或从备份恢复');
    // Limit display size to the page without reducing the embedded resolution.
    const scale = Math.min(1, (Number(node.attrs?.width) || 560) / picture.width, 580 / picture.width, 860 / picture.height);
    const cx = Math.max(1, Math.round(picture.width * 9525 * scale));
    const cy = Math.max(1, Math.round(picture.height * 9525 * scale));
    const id = ++state.drawingId;
    return `<w:r><w:drawing><wp:inline><wp:extent cx="${cx}" cy="${cy}"/>
      <wp:docPr id="${id}" name="${escape(picture.name)}"/>
      <a:graphic><a:graphicData uri="${drawing}/picture"><pic:pic>
      <pic:nvPicPr><pic:cNvPr id="${id}" name="${escape(picture.name)}"/><pic:cNvPicPr/></pic:nvPicPr>
      <pic:blipFill><a:blip r:embed="${picture.rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>
      <pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm>
      <a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>
      </pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  }
  const marks = new Set(node.marks?.map(m => m.type));
  const url = String(node.marks?.find(m => m.type === 'link')?.attrs?.href ?? '');
  const link = /^https?:\/\//i.test(url);
  const props = [
    marks.has('code') && '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>',
    marks.has('bold') && '<w:b/>', marks.has('italic') && '<w:i/>', marks.has('strike') && '<w:strike/>',
    link && '<w:color w:val="535CA8"/>', (link || marks.has('underline')) && '<w:u w:val="single"/>'
  ].filter(Boolean).join('');
  const text = escape(node.text ?? '').replace(/\r\n?|\n|\t/g, c =>
    `</w:t>${c === '\t' ? '<w:tab/>' : '<w:br/>'}<w:t xml:space="preserve">`);
  const run = `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}<w:t xml:space="preserve">${text}</w:t></w:r>`;
  if (!link) return run;
  if (!state.links.has(url)) state.links.set(url, `rIdLink${state.links.size + 1}`);
  return `<w:hyperlink r:id="${state.links.get(url)}">${run}</w:hyperlink>`;
}

function paragraph(content: string, style = 'Normal', indent = 0) {
  const spacing = indent ? `<w:ind w:left="${Math.min(4320, indent * 360)}"/>` : '';
  return `<w:p><w:pPr><w:pStyle w:val="${style}"/>${spacing}</w:pPr>${content}</w:p>`;
}

function blocks(node: RichNode, state: RenderState, depth = 0, prefix = ''): string {
  const children = node.content ?? [];
  if (node.type === 'orderedList' || node.type === 'bulletList') {
    const start = Number(node.attrs?.start) || 1;
    return children.map((item, i) => blocks(item, state, depth + 1,
      node.type === 'orderedList' ? `${start + i}. ` : '• ')).join('');
  }
  if (node.type === 'doc' || node.type === 'listItem' || node.type === 'blockquote') {
    return children.map((child, i) => blocks(child, state, node.type === 'blockquote' ? depth + 1 : depth, i ? '' : prefix)).join('');
  }
  if (node.type === 'horizontalRule') return paragraph('<w:r><w:t>————————</w:t></w:r>');
  const style = node.type === 'heading' ? `Heading${Number(node.attrs?.level) || 2}` : node.type === 'codeBlock' ? 'Code' : 'Normal';
  const runs = node.type === 'image' ? inline(node, state) : children.map(child => inline(child, state)).join('');
  return paragraph((prefix ? inline({ text: prefix }, state) : '') + runs, style, depth);
}

function relationships(items: string[]) {
  return header + `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${items.join('')}</Relationships>`;
}

const styles = header + `<w:styles xmlns:w="${word}">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/><w:pPr><w:spacing w:after="120" w:line="320" w:lineRule="auto"/></w:pPr>
    <w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="微软雅黑"/><w:sz w:val="22"/></w:rPr>
  </w:style>
  ${['Title','Heading1','Heading2','Heading3'].map((id,i) =>
    `<w:style w:type="paragraph" w:styleId="${id}"><w:name w:val="${i ? 'heading ' + i : id}"/>
     <w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:spacing w:before="180" w:after="160"/></w:pPr>
     <w:rPr><w:b/><w:sz w:val="${[36,32,28,24][i]}"/></w:rPr></w:style>`).join('')}
  <w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/>
    <w:rPr><w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/></w:rPr></w:style>
</w:styles>`;

// Write the small XML parts from memory and stream the images from the selected
// destination. A writable system TEMP directory or an external template isn't required.
async function writeDocument(file: string, body: string, state: RenderState) {
  const zip = new ZipFile();
  const addXml = (name: string, xml: string) => zip.addBuffer(Buffer.from(xml), name);
  const images = [...state.images.values()];
  addXml('[Content_Types].xml', header + `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Default Extension="xml" ContentType="application/xml"/>
    ${Object.entries(extensions).map(([mime, ext]) => `<Default Extension="${ext}" ContentType="${mime}"/>`).join('')}
    <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
    <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  </Types>`);
  addXml('_rels/.rels', relationships([
    `<Relationship Id="rId1" Type="${office}/officeDocument" Target="word/document.xml"/>`
  ]));
  addXml('word/_rels/document.xml.rels', relationships([
    `<Relationship Id="rIdStyles" Type="${office}/styles" Target="styles.xml"/>`,
    ...images.map(p => `<Relationship Id="${p.rid}" Type="${office}/image" Target="media/${p.media}"/>`),
    ...[...state.links].map(([url, rid]) => `<Relationship Id="${rid}" Type="${office}/hyperlink" Target="${escape(url)}" TargetMode="External"/>`)
  ]));
  addXml('word/styles.xml', styles);
  addXml('word/document.xml', header + `<w:document xmlns:w="${word}" xmlns:r="${office}"
    xmlns:wp="${drawing}/wordprocessingDrawing" xmlns:a="${drawing}/main" xmlns:pic="${drawing}/picture">
    <w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/>
    <w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/>
    </w:sectPr></w:body></w:document>`);
  const output = await fsp.open(file, 'wx');
  try {
    const stream = zip.outputStream as Readable;
    zip.on('error', error => stream.destroy(error));
    const writing = pipeline(stream, output.createWriteStream());
    // Writer rejects stored entries with a trailing size descriptor. Stream
    // images using DEFLATE so readers can locate the end of each entry.
    for (const image of images) zip.addFile(image.source, `word/media/${image.media}`, { compressionLevel: 1 });
    zip.end();
    await writing;
  } catch (error) {
    await output.close();
    await fsp.unlink(file).catch(() => {});
    throw error;
  }
}

function collectImageIds(node: RichNode, ids: Set<string>) {
  if (node.type === 'image') ids.add(String(node.attrs?.assetId));
  for (const child of node.content ?? []) collectImageIds(child, ids);
}

async function copyAsset(store: Store, asset: Attachment, folder: string) {
  const name = attachmentFilename(asset);
  try {
    const saved = await saveAttachmentCopy(store.assetPath(asset), path.join(folder, name), store.root);
    return saved.name;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`未能导出“${name}”，请检查附件和保存位置是否存在`);
    throw error;
  }
}

export async function exportDocx(store: Store, destination: string, id: string): Promise<string> {
  const { note, attachments } = store.get(id);
  const folder = path.join(destination, '附件');
  await fsp.mkdir(folder, { recursive: true });
  const state: RenderState = { images: new Map(), links: new Map(), drawingId: 0 };
  const imageIds = new Set<string>();
  collectImageIds(note.document, imageIds);
  const files: string[] = [];
  for (const asset of attachments) {
    // Images removed from the editor can still be in storage for undo.
    if (asset.kind === 'image' && !imageIds.has(asset.id)) continue;
    const name = await copyAsset(store, asset, folder);
    if (asset.kind === 'file') {
      files.push(name);
      continue;
    }
    const source = path.join(folder, name);
    const size = imageSize(await fsp.readFile(source), asset.mime);
    if (!size || size.width <= 0 || size.height <= 0) throw new Error(`无法读取图片“${name}”，请检查图片或改用网页导出`);
    const n = state.images.size + 1;
    state.images.set(asset.id, { ...size, source, name, media: `image${n}.${extensions[asset.mime]}`, rid: `rIdImage${n}` });
  }

  const title = displayTitle(note);
  const body = [
    paragraph(inline({ text: title }, state), 'Title'),
    note.tags.length ? paragraph(inline({ text: `标签：${note.tags.join('、')}` }, state)) : '',
    blocks(note.document, state),
    files.length ? paragraph(inline({ text: '随附文件' }, state), 'Heading2') : '',
    ...files.map(name => paragraph(inline({ text: name }, state)))
  ].join('');
  const stem = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 80).replace(/[\uD800-\uDBFF]$/, '').replace(/[. ]+$/, '');
  const file = path.join(destination, `随手记-${stem || '未命名记录'}.docx`);
  await writeDocument(file, body, state);
  return file;
}
