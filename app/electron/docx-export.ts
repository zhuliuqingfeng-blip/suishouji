import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { crc32 } from 'node:zlib';
import { ZipFile } from 'yazl';
import { attachmentFilename, saveAttachmentCopy } from './attachment-files.js';
import { displayTitle, type Store } from './store.js';
import { exportAttachments } from './note-export.js';
import { jpegInfo, orientedPng } from './jpeg-orientation.js';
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
  rotate: boolean;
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

// Decoders can recover partial pixels from truncated images. Require the
// actual PNG payload and end chunk, including the data checksums.
function completePng(bytes: Buffer) {
  if (bytes.length < 33 || bytes.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
      bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') return false;
  let data = false;
  for (let at = 8; at + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(at);
    const end = at + 8 + length;
    if (end + 4 > bytes.length) return false;
    const type = bytes.toString('latin1', at + 4, at + 8);
    if ((type === 'IHDR' || type === 'IDAT' || type === 'IEND') &&
        crc32(bytes.subarray(at + 4, end)) !== bytes.readUInt32BE(end)) return false;
    if (type === 'IDAT' && length) data = true;
    if (type === 'IEND') return data && length === 0;
    at = end + 4;
  }
  return false;
}

function imageSize(b: Buffer, mime: string) {
  if (mime === 'image/png' && completePng(b))
    return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
  if (mime === 'image/gif' && b.length >= 14 && b.toString('ascii', 0, 3) === 'GIF' && b.lastIndexOf(0x3b) >= 13)
    return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
  if (mime === 'image/bmp' && b.length >= 26 && b.toString('ascii', 0, 2) === 'BM' && b.readUInt32LE(2) <= b.length)
    return { width: b.readInt32LE(18), height: Math.abs(b.readInt32LE(22)) };
  if (mime === 'image/webp' && b.length >= 30 && b.toString('ascii', 8, 12) === 'WEBP' && b.readUInt32LE(4) + 8 <= b.length) {
    const format = b.toString('ascii', 12, 16);
    if (format === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
    if (format === 'VP8L') return { width: 1 + (b.readUInt16LE(21) & 16383), height: 1 + (b.readUInt32LE(21) >>> 14 & 16383) };
    if (format === 'VP8 ') return { width: b.readUInt16LE(26) & 16383, height: b.readUInt16LE(28) & 16383 };
  }
  if (mime === 'image/jpeg') {
    const info = jpegInfo(b);
    if (info?.complete) return info;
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
    for (const image of images) {
      const target = `word/media/${image.media}`;
      if (!image.rotate) zip.addFile(image.source, target, { compressionLevel: 1 });
      else zip.addReadStreamLazy(target, { compressionLevel: 1 }, done => {
        fsp.readFile(image.source)
          .then(bytes => orientedPng(bytes, image.width, image.height))
          .then(png => done(null, Readable.from(png)), error => done(error, Readable.from([])));
      });
    }
    zip.end();
    await writing;
  } catch (error) {
    await output.close();
    await fsp.unlink(file).catch(() => {});
    throw error;
  }
}

async function copyAsset(store: Store, asset: Attachment, folder: string, finalDir: string) {
  const name = attachmentFilename(asset);
  try {
    const saved = await saveAttachmentCopy(store.assetPath(asset), path.join(folder, name), store.root, finalDir);
    return saved.name;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`未能导出“${name}”，请检查附件和保存位置是否存在`);
    throw error;
  }
}

function wordFilename(finalFolder: string, title: string) {
  // Count UTF-16 units in the published path. Leave headroom below MAX_PATH
  // for Word's lock file. The staging directory has a different length.
  const budget = Math.min(80, 255 - path.join(path.resolve(finalFolder), '随手记-.docx').length);
  if (budget < 1) throw new Error('Word 文档路径过长，请选择层级更浅的文件夹');
  const stem = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, budget).replace(/[\uD800-\uDBFF]$/, '').replace(/[. ]+$/, '');
  return `随手记-${stem || '未命名记录'.slice(0, budget)}.docx`;
}

export async function exportDocx(store: Store, destination: string, id: string,
  decodeImage: (bytes: Buffer) => Promise<boolean>, finalFolder = destination): Promise<string> {
  const detail = store.get(id);
  const { note } = detail;
  const title = displayTitle(note);
  const file = path.join(destination, wordFilename(finalFolder, title));
  const folder = path.join(destination, '附件');
  const finalDir = path.join(finalFolder, '附件');
  await fsp.mkdir(folder, { recursive: true });
  const state: RenderState = { images: new Map(), links: new Map(), drawingId: 0 };
  const files: string[] = [];
  for (const asset of exportAttachments(detail)) {
    const name = await copyAsset(store, asset, folder, finalDir);
    if (asset.kind === 'file') {
      files.push(name);
      continue;
    }
    const source = path.join(folder, name);
    const bytes = await fsp.readFile(source);
    const size = imageSize(bytes, asset.mime);
    if (!size || size.width <= 0 || size.height <= 0 || bytes.length !== asset.size)
      throw new Error(`无法读取图片“${name}”，文件可能不完整，请检查原图或改用网页导出`);
    const n = state.images.size + 1;
    const rotate = 'orientation' in size && size.orientation !== 1;
    // Rotated JPEGs are already decoded by orientedPng while writing the ZIP.
    if (!rotate && !await decodeImage(bytes))
      throw new Error(`无法解码图片“${name}”，请检查原图或改用网页导出`);
    const ext = rotate ? 'png' : extensions[asset.mime];
    state.images.set(asset.id, { ...size, source, name, rotate, media: `image${n}.${ext}`, rid: `rIdImage${n}` });
  }

  const body = [
    paragraph(inline({ text: title }, state), 'Title'),
    note.tags.length ? paragraph(inline({ text: `标签：${note.tags.join('、')}` }, state)) : '',
    blocks(note.document, state),
    files.length ? paragraph(inline({ text: '随附文件' }, state), 'Heading2') : '',
    ...files.map(name => paragraph(inline({ text: name }, state)))
  ].join('');
  await writeDocument(file, body, state);
  return file;
}
