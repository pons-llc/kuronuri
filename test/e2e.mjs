// End-to-end test: build a sample PDF with text, redact it in dist/kuronuri.html
// (headless Chrome/Edge), then confirm the output contains no text at all.
// Usage: npm run build && npm test   (set BROWSER=path\to\chrome.exe if needed)
import { mkdirSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import puppeteer from 'puppeteer-core';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';

const root = join(import.meta.dirname, '..');
const out = join(root, 'test', 'out');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

const candidates = [
  process.env.BROWSER,
  'C:/Program Files/Google/Chrome/Application/chrome.exe',
  'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
].filter(Boolean);
const executablePath = candidates.find((p) => existsSync(p));
if (!executablePath) throw new Error('Chrome/Edge not found. Set BROWSER env var.');

const SECRET_NAME = '山田太郎';
const SECRET_TEL = '090-1234-5678';
const KEEP = '提出日';

const browser = await puppeteer.launch({ executablePath, headless: true });
let failed = false;
const check = (cond, msg) => {
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${msg}`);
  if (!cond) failed = true;
};

try {
  // 1) Make a sample PDF with real (selectable) text.
  const src = await browser.newPage();
  await src.setContent(`<html><body style="font-family:'Yu Gothic','Meiryo',sans-serif;font-size:18px;padding:40px">
    <h1>テスト文書</h1>
    <p>${KEEP}：2026年12月2日</p>
    <p>氏名：${SECRET_NAME}　様</p>
    <p>電話：${SECRET_TEL}</p>
    <p>This line stays visible.</p>
    <div style="writing-mode:vertical-rl;height:300px;margin-top:20px">縦書き：${SECRET_NAME}の住所</div>
  </body></html>`);
  const samplePath = join(out, 'sample.pdf');
  await src.pdf({ path: samplePath, format: 'A4' });
  await src.close();

  const textOf = async (bytes) => {
    const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), useSystemFonts: true }).promise;
    let s = '';
    for (let i = 1; i <= doc.numPages; i++) {
      const tc = await (await doc.getPage(i)).getTextContent();
      s += tc.items.map((it) => it.str).join('');
    }
    await doc.loadingTask.destroy();
    return s;
  };
  const sampleText = (await textOf(readFileSync(samplePath))).normalize('NFKC').replace(/\s+/g, ''); // Chrome emits Kangxi radicals (⼭) for some kanji
  check(sampleText.includes(SECRET_NAME) && sampleText.includes(SECRET_TEL), 'sample PDF contains the secret text');

  // 2) Open the tool.
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('dialog', (d) => d.accept());
  await page.setViewport({ width: 1400, height: 1000 });
  const cdp = await page.createCDPSession();
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: out });

  await page.goto(pathToFileURL(join(root, 'dist', 'kuronuri.html')).href);
  await page.waitForFunction(() => document.documentElement.dataset.ready, { timeout: 30000 });
  check(await page.evaluate(() => document.documentElement.dataset.ready === '1'), 'app initialised');

  const input = await page.$('#file-input');
  await input.uploadFile(samplePath);
  await page.waitForSelector('.page canvas', { timeout: 30000 });
  await page.waitForFunction(() => document.querySelector('.page canvas').width > 0, { timeout: 30000 });

  // 3) Search-based redaction.
  await page.type('#search-terms', `${SECRET_NAME}\n${SECRET_TEL}`);
  await page.click('#search-btn');
  await page.waitForFunction(() => /件見つかりました|見つかりませんでした|エラー/.test(document.querySelector('#search-result').textContent));
  const searchMsg = await page.$eval('#search-result', (e) => e.textContent);
  console.log('      search:', searchMsg);
  check(/3 件見つかりました/.test(searchMsg), 'found 3 matches (name x2 incl. vertical, tel x1)');

  // 4) Manual redaction by dragging (over the heading).
  const box = await (await page.$('.page .overlay')).boundingBox();
  await page.mouse.move(box.x + 40, box.y + 40);
  await page.mouse.down();
  await page.mouse.move(box.x + 250, box.y + 90, { steps: 5 });
  await page.mouse.up();
  const count = await page.$eval('#rect-count', (e) => e.textContent);
  console.log('      ', count);
  await page.screenshot({ path: join(out, 'screenshot-editor.png') });

  // 5) Export and download.
  await page.click('#export-btn');
  await page.waitForFunction(() => document.querySelector('#export-result .ok, #export-result .ng'), { timeout: 60000 });
  const result = await page.$eval('#export-result', (e) => e.innerText);
  console.log(result.split('\n').map((l) => '      ' + l).join('\n'));
  check(result.includes('検証OK'), 'in-app verification passed');
  await page.screenshot({ path: join(out, 'screenshot-exported.png') });
  await page.click('#export-result a.download');
  let downloaded;
  for (let i = 0; i < 50 && !downloaded; i++) {
    await new Promise((r) => setTimeout(r, 200));
    downloaded = readdirSync(out).find((f) => f.endsWith('_黒塗り.pdf'));
  }
  check(!!downloaded, 'output PDF downloaded');

  // 6) Independent verification in Node.
  const outBytes = readFileSync(join(out, downloaded));
  const outText = await textOf(outBytes);
  check(outText.length === 0, `output has no extractable text (got ${JSON.stringify(outText.slice(0, 40))})`);
  const raw = outBytes.toString('latin1');
  check(!/\/Font|\/Annots|\/Metadata|\/Info|\/JavaScript|\/EmbeddedFile/.test(raw), 'output has no fonts/annots/metadata/JS/attachments');
  check(errors.length === 0, `no console errors${errors.length ? ': ' + errors.join(' | ') : ''}`);

  // Re-open the output in the tool for a visual check screenshot.
  await (await page.$('#file-input')).uploadFile(join(out, downloaded));
  await page.waitForFunction((n) => document.querySelector('#file-name').textContent === n, {}, downloaded);
  await page.waitForFunction(() => !document.querySelector('.redact'));
  await new Promise((r) => setTimeout(r, 800));
  await page.screenshot({ path: join(out, 'screenshot-output.png') });

  // 7) Detection of fake redactions (text still present under solid boxes).
  const fake = await browser.newPage();
  await fake.setContent(`<html><body style="font-family:'Yu Gothic','Meiryo',sans-serif;font-size:16px;padding:40px">
    <div style="background:#1a2a6c;color:#fff;padding:8px">お知らせ（白文字の見出しは検知しない）</div>
    <p>通常の文章です。句読点、記号・数字123も含みます。</p>
    <p style="font-size:9px">小さい文字の注記も検知しないこと。</p>
    <p>黒塗り：<span style="background:#000;color:#000">山田花子</span></p>
    <p>氏名：<span style="background:#000;color:#000">鈴木一郎</span> 様</p>
    <p>白文字：<span style="color:#fff">秘密の番号1234</span></p>
    <p>灰色の四角：<span style="background:#d2d2d2;color:#d2d2d2">佐藤</span></p>
  </body></html>`);
  const fakePath = join(out, 'fake.pdf');
  await fake.pdf({ path: fakePath, format: 'A4', printBackground: true });
  await fake.close();

  await (await page.$('#file-input')).uploadFile(fakePath);
  await page.waitForFunction(() => document.querySelector('#file-name').textContent === 'fake.pdf');
  await page.waitForFunction(() => !document.querySelector('#detect-btn').disabled);
  await page.click('#detect-btn');
  await page.waitForFunction(() => document.querySelector('#detect-result .ok, #detect-result .ng'), { timeout: 60000 });
  const found = await page.$$eval('#detect-result li', (lis) => lis.map((l) => l.textContent));
  console.log('      detect:', await page.$eval('#detect-result > div', (e) => e.textContent));
  found.forEach((f) => console.log('       -', f));
  const has = (k, t) => found.some((f) => f.includes(k + '「') && f.normalize('NFKC').includes(t));
  check(has('黒', '山田花子'), 'detected black box: 山田花子');
  check(has('黒', '鈴木一郎'), 'detected black box inside a line: 鈴木一郎');
  check(has('白', '秘密の番号1234'), 'detected white text: 秘密の番号1234');
  check(has('白', '佐藤'), 'detected light gray (RGB 210) box: 佐藤');
  check(found.length === 4, `no false positives (got ${found.length})`);
  await page.screenshot({ path: join(out, 'screenshot-detect.png') });

  // Fix them: add findings as redactions and export.
  await page.$$eval('#detect-result button', (bs) => bs.find((b) => b.textContent.includes('追加')).click());
  for (const f of readdirSync(out)) if (f.endsWith('_黒塗り.pdf')) rmSync(join(out, f));
  await page.click('#export-btn');
  await page.waitForFunction(() => document.querySelector('#export-result .ok, #export-result .ng'), { timeout: 60000 });
  check((await page.$eval('#export-result', (e) => e.innerText)).includes('検証OK'), 'fixed PDF verified');
} finally {
  await browser.close();
}
console.log(failed ? '\nSOME CHECKS FAILED' : '\nALL CHECKS PASSED');
process.exit(failed ? 1 : 0);
