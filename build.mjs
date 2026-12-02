// Builds dist/kuronuri.html: one self-contained HTML file (no network access needed).
// Usage: npm run build
// SPDX-License-Identifier: MIT
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { join } from 'node:path';

const root = import.meta.dirname;
const pdfjsDir = join(root, 'node_modules', 'pdfjs-dist');
const read = (...p) => readFileSync(join(...p));
const readText = (...p) => readFileSync(join(...p), 'utf8');
const pkg = JSON.parse(readText(root, 'package.json'));
const pdfjsPkg = JSON.parse(readText(pdfjsDir, 'package.json'));

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const gz64 = (buf) => gzipSync(buf, { level: 9 }).toString('base64');
const hashes = [];
const embed = (label, buf) => {
  hashes.push([label, sha256(buf)]);
  return gz64(buf);
};

// ---- Third-party assets ------------------------------------------------------
const pdfjsLib = read(pdfjsDir, 'build', 'pdf.min.mjs');
const pdfjsWorker = read(pdfjsDir, 'build', 'pdf.worker.min.mjs');

const cmaps = {};
for (const f of readdirSync(join(pdfjsDir, 'cmaps')).sort()) {
  if (f.endsWith('.bcmap')) cmaps[f] = gzipSync(read(pdfjsDir, 'cmaps', f), { level: 9 }).toString('base64');
}
hashes.push(['pdfjs-dist/cmaps/*.bcmap (' + Object.keys(cmaps).length + ' files)', '-']);

const wasm = {
  'openjpeg.wasm': embed('pdfjs-dist/wasm/openjpeg.wasm', read(pdfjsDir, 'wasm', 'openjpeg.wasm')),
  'jbig2.wasm': embed('pdfjs-dist/wasm/jbig2.wasm', read(pdfjsDir, 'wasm', 'jbig2.wasm')),
};

const assets = {
  pdfjs: embed('pdfjs-dist/build/pdf.min.mjs', pdfjsLib),
  worker: embed('pdfjs-dist/build/pdf.worker.min.mjs', pdfjsWorker),
  cmaps,
  wasm,
};

// ---- License texts -------------------------------------------------------------
const v = pdfjsPkg.version;
const licenses = [
  { name: 'kuronuri', version: pkg.version, license: 'MIT', text: readText(root, 'LICENSE') },
  {
    name: 'PDF.js (pdfjs-dist)', version: v, license: 'Apache-2.0',
    note: 'Unmodified pdf.min.mjs / pdf.worker.min.mjs, embedded gzip+base64. https://github.com/mozilla/pdf.js',
    text: readText(pdfjsDir, 'LICENSE'),
  },
  {
    name: 'Adobe CMap resources (via pdfjs-dist/cmaps)', version: v, license: 'BSD-3-Clause',
    note: 'Unmodified *.bcmap files, embedded gzip+base64.',
    text: readText(pdfjsDir, 'cmaps', 'LICENSE'),
  },
  {
    name: 'OpenJPEG (via pdfjs-dist/wasm/openjpeg.wasm)', version: v, license: 'BSD-2-Clause',
    text: readText(pdfjsDir, 'wasm', 'LICENSE_OPENJPEG') + '\n\n----- pdf.js OpenJPEG wrapper -----\n\n' +
      readText(pdfjsDir, 'wasm', 'LICENSE_PDFJS_OPENJPEG'),
  },
  {
    name: 'PDFium JBIG2 decoder (via pdfjs-dist/wasm/jbig2.wasm)', version: v, license: 'BSD-3-Clause AND Apache-2.0',
    text: readText(pdfjsDir, 'wasm', 'LICENSE_JBIG2') + '\n\n----- pdf.js JBIG2 wrapper -----\n\n' +
      readText(pdfjsDir, 'wasm', 'LICENSE_PDFJS_JBIG2'),
  },
];

// ---- Assemble --------------------------------------------------------------------
const safeJson = (obj) => JSON.stringify(obj).replace(/</g, '\\u003c');
const safeScript = (code, name) => {
  if (/<\/script|<!--/i.test(code)) throw new Error(`${name} contains "</script" or "<!--"`);
  return code;
};

const bundledList = licenses
  .slice(1)
  .map((l) => `    - ${l.name} ${l.version} (${l.license})`)
  .join('\n');

let html = readText(root, 'src', 'template.html');
const replacements = {
  BUNDLED_LIST: bundledList,
  VERSION: pkg.version,
  STYLE: readText(root, 'src', 'style.css'),
  LICENSES_JSON: safeJson(licenses),
  ASSETS_JSON: safeJson(assets),
  PDF_WRITER_JS: safeScript(readText(root, 'src', 'pdf-writer.js'), 'pdf-writer.js'),
  APP_JS: safeScript(readText(root, 'src', 'app.js'), 'app.js'),
};
for (const [key, value] of Object.entries(replacements)) {
  const token = `/*@@${key}@@*/`;
  if (!html.includes(token)) throw new Error(`Template token missing: ${token}`);
  html = html.replaceAll(token, () => value);
}

mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist', 'kuronuri.html'), html);

// Landing page for GitHub Pages (download button, usage, SHA-256)
const toolSha = sha256(Buffer.from(html));
writeFileSync(join(root, 'dist', 'kuronuri.html.sha256'), `${toolSha}  kuronuri.html\n`);
let site = readText(root, 'src', 'site.html');
const siteValues = {
  VERSION: pkg.version,
  SIZE_MB: (Buffer.byteLength(html) / 1024 / 1024).toFixed(1),
  SHA256: toolSha,
  PDFJS_VERSION: pdfjsPkg.version,
};
for (const [key, value] of Object.entries(siteValues)) {
  const token = `/*@@${key}@@*/`;
  if (!site.includes(token)) throw new Error(`Site token missing: ${token}`);
  site = site.replaceAll(token, () => value);
}
writeFileSync(join(root, 'dist', 'index.html'), site);

// THIRD_PARTY_NOTICES.md (also kept in the repo)
let notices = `# Third-party notices\n\n` +
  `dist/kuronuri.html に同梱しているサードパーティ製ソフトウェアとそのライセンスです。\n` +
  `このファイルは \`npm run build\` で自動生成されます。\n\n` +
  `## 同梱ファイルの SHA-256（改変していないことの確認用）\n\n| file | sha256 |\n|---|---|\n` +
  hashes.map(([f, h]) => `| ${f} | \`${h}\` |`).join('\n') + '\n';
for (const l of licenses.slice(1)) {
  notices += `\n---\n\n## ${l.name} ${l.version} — ${l.license}\n\n`;
  if (l.note) notices += `${l.note}\n\n`;
  notices += '```text\n' + l.text.trim() + '\n```\n';
}
writeFileSync(join(root, 'THIRD_PARTY_NOTICES.md'), notices);

const size = Buffer.byteLength(html);
console.log(`dist/kuronuri.html  ${(size / 1024 / 1024).toFixed(2)} MB  (pdfjs-dist ${v})`);
