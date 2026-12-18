import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../dist-electron/store.js';
import { appRoot, repoRoot, packagesRoot } from './paths.mjs';

const { version } = JSON.parse(await fs.readFile(path.join(appRoot, 'package.json'), 'utf8'));
const name = `suishouji-${version}-setup-x64.exe`;
const installer = path.join(repoRoot, '.artifacts', 'installer', name);
const output = path.join(packagesRoot, name);
const checksum = path.join(packagesRoot, `SHA256SUMS-${version}.txt`);

await fs.mkdir(packagesRoot, { recursive: true });
const digest = await sha256(installer);
await fs.copyFile(installer, output);
if (await sha256(output) !== digest) throw new Error('归档安装包与构建产物不一致');
await fs.writeFile(checksum, `${digest}  ${name}\n`);
console.log('已归档 Windows 安装包及 SHA-256 校验文件', output, checksum);
