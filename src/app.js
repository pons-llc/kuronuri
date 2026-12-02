/*
 * kuronuri - browser-only PDF redaction tool
 * SPDX-License-Identifier: MIT
 *
 * How redaction works (the important part):
 *   Every page is rendered to a bitmap, the black boxes are painted onto the
 *   bitmap pixels, and a brand-new PDF is assembled from those bitmaps only.
 *   The original text, fonts, metadata, annotations, attachments etc. are
 *   never copied, so nothing can be recovered from "under" the black boxes.
 */
(async () => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const MAX_EXPORT_PIXELS = 16_000_000; // stay within Safari/iOS canvas limits
  const JPEG_QUALITY = 0.9;

  // ------------------------------------------------------------------
  // Embedded assets (pdf.js, its worker, CMaps, wasm decoders)
  // ------------------------------------------------------------------
  const ASSETS = JSON.parse($('#kuronuri-assets').textContent);
  const LICENSES = JSON.parse($('#kuronuri-licenses').textContent);

  function b64ToBytes(b64) {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  async function gunzip(b64) {
    const stream = new Blob([b64ToBytes(b64)]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }
  const jsBlobUrl = (bytes) => URL.createObjectURL(new Blob([bytes], { type: 'text/javascript' }));

  const [libCode, workerCode] = await Promise.all([gunzip(ASSETS.pdfjs), gunzip(ASSETS.worker)]);
  const pdfjsLib = await import(jsBlobUrl(libCode));
  pdfjsLib.GlobalWorkerOptions.workerSrc = jsBlobUrl(workerCode);

  /** Serves CMaps / wasm from the embedded assets instead of the network. */
  class EmbeddedBinaryDataFactory {
    constructor() {}
    async fetch({ kind, filename }) {
      const table = kind === 'cMapUrl' ? ASSETS.cmaps : kind === 'wasmUrl' ? ASSETS.wasm : null;
      const data = table && table[filename];
      if (!data) throw new Error(`Embedded data not available: ${kind} ${filename}`);
      return gunzip(data);
    }
  }

  const DOC_OPTIONS = {
    BinaryDataFactory: EmbeddedBinaryDataFactory,
    useWorkerFetch: false,
    cMapPacked: true,
    isEvalSupported: false,
    enableXfa: false,
    disableWorkerRendering: true,
    useSystemFonts: true,
  };

  // ------------------------------------------------------------------
  // State
  // ------------------------------------------------------------------
  /**
   * pages[i] = { num, w, h, rects: Rect[], el, canvas, overlay, rendered, task }
   * Rect = { id, x, y, w, h, src: 'manual'|'search' }  (PDF points, top-left origin,
   *         in the page's rotated "as displayed" coordinate system)
   */
  const state = {
    doc: null,
    fileName: '',
    pages: [],
    zoom: 1,
    selected: null, // { page, id }
    undo: [],
    busy: false,
  };
  let nextId = 1;

  // ------------------------------------------------------------------
  // Loading
  // ------------------------------------------------------------------
  const viewer = $('#viewer');
  const pagesEl = $('#pages');
  const emptyEl = $('#empty');

  $('#open-btn').addEventListener('click', () => $('#file-input').click());
  $('#file-input').addEventListener('change', (e) => {
    const f = e.target.files[0];
    if (f) openFile(f);
    e.target.value = '';
  });
  viewer.addEventListener('dragover', (e) => {
    e.preventDefault();
    emptyEl.classList.add('drag');
  });
  viewer.addEventListener('dragleave', () => emptyEl.classList.remove('drag'));
  viewer.addEventListener('drop', (e) => {
    e.preventDefault();
    emptyEl.classList.remove('drag');
    const f = [...e.dataTransfer.files].find((x) => x.type === 'application/pdf' || /\.pdf$/i.test(x.name));
    if (f) openFile(f);
    else alert('PDFファイルをドロップしてください。');
  });
  // Prevent the browser from navigating away when a file is dropped outside the viewer.
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  async function openFile(file) {
    if (state.busy) return;
    if (state.pages.some((p) => p.rects.length) && !confirm('現在の黒塗り指定は破棄されます。新しいPDFを開きますか？')) return;
    const data = new Uint8Array(await file.arrayBuffer());
    const task = pdfjsLib.getDocument({ ...DOC_OPTIONS, data });
    task.onPassword = (update, reason) => {
      const msg = reason === pdfjsLib.PasswordResponses.INCORRECT_PASSWORD
        ? 'パスワードが違います。もう一度入力してください。'
        : 'このPDFはパスワードで保護されています。パスワードを入力してください。';
      const pw = prompt(msg);
      if (pw === null) task.destroy();
      else update(pw);
    };
    let doc;
    try {
      doc = await task.promise;
    } catch (err) {
      if (err?.name !== 'PasswordException') alert('PDFを開けませんでした。\n' + err);
      return;
    }
    if (state.doc) await state.doc.loadingTask.destroy();
    state.doc = doc;
    state.fileName = file.name;
    state.undo = [];
    state.selected = null;
    $('#file-name').textContent = file.name;
    $('#export-result').innerHTML = '';
    $('#search-result').textContent = '';
    $('#detect-result').textContent = '';
    await buildPages();
    updateUi();
  }

  // ------------------------------------------------------------------
  // Page display
  // ------------------------------------------------------------------
  const observer = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        if (e.isIntersecting) renderPreview(e.target._page);
      }
    },
    { root: viewer, rootMargin: '600px 0px' }
  );

  async function buildPages() {
    observer.disconnect();
    pagesEl.textContent = '';
    state.pages = [];
    for (let num = 1; num <= state.doc.numPages; num++) {
      const page = await state.doc.getPage(num);
      const vp = page.getViewport({ scale: 1 });
      const p = { num, w: vp.width, h: vp.height, rects: [], rendered: 0, task: null };
      const el = document.createElement('div');
      el.className = 'page';
      el._page = p;
      const no = document.createElement('div');
      no.className = 'page-no';
      no.textContent = num;
      const canvas = document.createElement('canvas');
      const overlay = document.createElement('div');
      overlay.className = 'overlay';
      el.append(no, canvas, overlay);
      Object.assign(p, { el, canvas, overlay });
      attachDrawing(p);
      pagesEl.append(el);
      state.pages.push(p);
    }
    emptyEl.hidden = state.pages.length > 0;
    layoutPages();
  }

  function layoutPages() {
    for (const p of state.pages) {
      p.el.style.width = `${p.w * state.zoom}px`;
      p.el.style.height = `${p.h * state.zoom}px`;
      p.rendered = 0;
      drawRects(p);
      drawFindings(p);
      observer.unobserve(p.el);
      observer.observe(p.el);
    }
  }

  async function renderPreview(p) {
    const scale = state.zoom * (window.devicePixelRatio || 1);
    if (p.rendered === scale) return;
    p.rendered = scale;
    if (p.task) p.task.cancel();
    const page = await state.doc.getPage(p.num);
    const vp = page.getViewport({ scale });
    const tmp = document.createElement('canvas');
    tmp.width = Math.ceil(vp.width);
    tmp.height = Math.ceil(vp.height);
    const task = page.render({ canvasContext: tmp.getContext('2d'), viewport: vp });
    p.task = task;
    try {
      await task.promise;
    } catch (err) {
      if (err?.name !== 'RenderingCancelledException') console.error(err);
      return;
    } finally {
      if (p.task === task) p.task = null;
    }
    if (p.rendered !== scale) return;
    p.canvas.width = tmp.width;
    p.canvas.height = tmp.height;
    p.canvas.getContext('2d').drawImage(tmp, 0, 0);
  }

  $('#zoom').addEventListener('change', (e) => {
    state.zoom = Number(e.target.value);
    layoutPages();
  });
  $('#see-through').addEventListener('change', (e) => {
    document.body.classList.toggle('solid', !e.target.checked);
  });

  // ------------------------------------------------------------------
  // Rectangles
  // ------------------------------------------------------------------
  function snapshot() {
    state.undo.push(state.pages.map((p) => p.rects.map((r) => ({ ...r }))));
    if (state.undo.length > 100) state.undo.shift();
  }
  function undo() {
    const snap = state.undo.pop();
    if (!snap) return;
    state.pages.forEach((p, i) => {
      p.rects = snap[i] || [];
      drawRects(p);
    });
    state.selected = null;
    updateUi();
  }

  function drawRects(p) {
    const z = state.zoom;
    p.overlay.querySelectorAll('.redact:not(.drawing)').forEach((n) => n.remove());
    for (const r of p.rects) {
      const d = document.createElement('div');
      d.className = 'redact' + (r.src !== 'manual' ? ' auto' : '');
      if (state.selected && state.selected.page === p && state.selected.id === r.id) d.classList.add('selected');
      Object.assign(d.style, {
        left: `${r.x * z}px`,
        top: `${r.y * z}px`,
        width: `${r.w * z}px`,
        height: `${r.h * z}px`,
      });
      d.dataset.id = r.id;
      const del = document.createElement('button');
      del.className = 'del';
      del.textContent = '×';
      del.title = '削除';
      d.append(del);
      p.overlay.append(d);
    }
  }

  function select(p, id) {
    const prev = state.selected?.page;
    state.selected = p ? { page: p, id } : null;
    if (prev && prev !== p) drawRects(prev);
    if (p) drawRects(p);
  }

  function removeRect(p, id) {
    snapshot();
    p.rects = p.rects.filter((r) => r.id !== id);
    state.selected = null;
    drawRects(p);
    updateUi();
  }

  function attachDrawing(p) {
    let start = null;
    let ghost = null;
    const toPt = (e) => {
      const b = p.overlay.getBoundingClientRect();
      return {
        x: Math.min(Math.max((e.clientX - b.left) / state.zoom, 0), p.w),
        y: Math.min(Math.max((e.clientY - b.top) / state.zoom, 0), p.h),
      };
    };
    p.overlay.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || state.busy) return;
      const hit = e.target.closest('.redact');
      if (hit) {
        const id = Number(hit.dataset.id);
        if (e.target.classList.contains('del')) removeRect(p, id);
        else select(p, id);
        e.preventDefault();
        return;
      }
      select(null);
      start = toPt(e);
      ghost = document.createElement('div');
      ghost.className = 'redact drawing';
      p.overlay.append(ghost);
      p.overlay.setPointerCapture(e.pointerId);
      e.preventDefault();
    });
    p.overlay.addEventListener('pointermove', (e) => {
      if (!start) return;
      const c = toPt(e);
      const z = state.zoom;
      Object.assign(ghost.style, {
        left: `${Math.min(start.x, c.x) * z}px`,
        top: `${Math.min(start.y, c.y) * z}px`,
        width: `${Math.abs(c.x - start.x) * z}px`,
        height: `${Math.abs(c.y - start.y) * z}px`,
      });
    });
    const finish = (e) => {
      if (!start) return;
      const c = toPt(e);
      const r = {
        x: Math.min(start.x, c.x),
        y: Math.min(start.y, c.y),
        w: Math.abs(c.x - start.x),
        h: Math.abs(c.y - start.y),
      };
      start = null;
      ghost.remove();
      ghost = null;
      if (r.w * state.zoom < 3 || r.h * state.zoom < 3) return;
      snapshot();
      p.rects.push({ id: nextId++, ...r, src: 'manual' });
      drawRects(p);
      updateUi();
    };
    p.overlay.addEventListener('pointerup', finish);
    p.overlay.addEventListener('pointercancel', () => {
      start = null;
      ghost?.remove();
      ghost = null;
    });
  }

  document.addEventListener('keydown', (e) => {
    if (e.target.matches('textarea, input, select')) return;
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      undo();
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && state.selected) {
      e.preventDefault();
      removeRect(state.selected.page, state.selected.id);
    } else if (e.key === 'Escape') {
      select(null);
    }
  });

  $('#undo-btn').addEventListener('click', undo);
  $('#clear-all-btn').addEventListener('click', () => {
    if (!confirm('すべての黒塗り指定を消しますか？')) return;
    snapshot();
    state.pages.forEach((p) => {
      p.rects = [];
      drawRects(p);
    });
    updateUi();
  });
  $('#clear-search-btn').addEventListener('click', () => {
    snapshot();
    state.pages.forEach((p) => {
      p.rects = p.rects.filter((r) => r.src === 'manual');
      drawRects(p);
    });
    updateUi();
  });

  // ------------------------------------------------------------------
  // Text search -> redaction boxes
  // ------------------------------------------------------------------
  function normalizeChar(c, foldWidth) {
    return foldWidth ? c.normalize('NFKC').toLowerCase() : c;
  }

  /**
   * Builds a searchable string for one page plus a map from every character of
   * that string back to (text item, character index within the item).
   */
  async function pageText(pdfPage, opts) {
    const tc = await pdfPage.getTextContent();
    let text = '';
    const map = [];
    tc.items.forEach((it, idx) => {
      if (typeof it.str !== 'string') return;
      const chars = Array.from(it.str);
      chars.forEach((c, ci) => {
        for (const nc of normalizeChar(c, opts.foldWidth)) {
          if (opts.ignoreSpace && /\s/u.test(nc)) continue;
          text += nc;
          map.push({ idx, ci });
        }
      });
      if (it.hasEOL && !opts.ignoreSpace) {
        text += '\n';
        map.push(null);
      }
    });
    return { text, map, items: tc.items, styles: tc.styles };
  }

  /**
   * Rough relative advance width of a character, used to locate a substring
   * inside a text item (pdf.js only gives the width of the whole item).
   * Full-width (CJK etc.) ≈ 1em, proportional Latin ≈ 0.55em.
   */
  function charWeight(c) {
    const cp = c.codePointAt(0);
    if (cp >= 0x1100 && (
      cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) ||
      (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || cp >= 0x20000
    )) return 1;
    if (c === ' ') return 0.3;
    return 0.55;
  }

  /**
   * Axis-aligned box (viewport units) covering characters [c0, c1) of a text item.
   * pad.a / pad.c = padding along / across the text, as a fraction of the font
   * height (negative values shrink the box).
   */
  function itemBox(it, style, vp, c0, c1, pad = { a: 0.08, c: 0.12 }) {
    const weights = Array.from(it.str, charWeight);
    const total = weights.reduce((a, b) => a + b, 0) || 1;
    const before = weights.slice(0, c0).reduce((a, b) => a + b, 0);
    const upto = before + weights.slice(c0, c1).reduce((a, b) => a + b, 0);
    const tx = pdfjsLib.Util.transform(vp.transform, it.transform);
    let angle = Math.atan2(tx[1], tx[0]);
    if (style?.vertical) angle += Math.PI / 2;
    const fontH = Math.hypot(tx[2], tx[3]);
    const ascent = fontH * (style?.ascent > 0 ? style.ascent : 0.8);
    const len = (style?.vertical ? it.height : it.width) * vp.scale;
    const dx = Math.cos(angle), dy = Math.sin(angle); // reading direction
    const ux = Math.sin(angle), uy = -Math.cos(angle); // "up" (towards ascent)
    const padA = fontH * pad.a; // along the text
    const padC = fontH * pad.c; // across the text
    const a0 = (len * before) / total - padA;
    const a1 = (len * upto) / total + padA;
    const u0 = ascent - fontH - padC;
    const u1 = ascent + padC;
    const xs = [], ys = [];
    for (const a of [a0, a1]) {
      for (const u of [u0, u1]) {
        xs.push(tx[4] + dx * a + ux * u);
        ys.push(tx[5] + dy * a + uy * u);
      }
    }
    const x0 = Math.max(0, Math.min(...xs)), y0 = Math.max(0, Math.min(...ys));
    const x1 = Math.min(vp.width, Math.max(...xs)), y1 = Math.min(vp.height, Math.max(...ys));
    return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }

  function findMatches(text, term, opts) {
    const out = [];
    if (opts.regex) {
      const re = new RegExp(term, 'gu' + (opts.foldWidth ? 'i' : ''));
      for (const m of text.matchAll(re)) {
        if (m[0].length) out.push([m.index, m.index + m[0].length]);
      }
    } else {
      let from = 0;
      for (;;) {
        const i = text.indexOf(term, from);
        if (i < 0) break;
        out.push([i, i + term.length]);
        from = i + term.length;
      }
    }
    return out;
  }

  /** Merge boxes of one match that touch/overlap (e.g. a word split into several text items). */
  function mergeBoxes(boxes) {
    const tol = 1;
    const touch = (a, b) =>
      a.x <= b.x + b.w + tol && b.x <= a.x + a.w + tol && a.y <= b.y + b.h + tol && b.y <= a.y + a.h + tol;
    const out = boxes.map((b) => ({ ...b }));
    for (let merged = true; merged; ) {
      merged = false;
      outer: for (let i = 0; i < out.length; i++) {
        for (let j = i + 1; j < out.length; j++) {
          if (!touch(out[i], out[j])) continue;
          const a = out[i], b = out[j];
          const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
          out[i] = { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
          out.splice(j, 1);
          merged = true;
          break outer;
        }
      }
    }
    return out;
  }

  const sameRect = (a, b) =>
    Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 && Math.abs(a.w - b.w) < 0.5 && Math.abs(a.h - b.h) < 0.5;

  $('#search-btn').addEventListener('click', async () => {
    const opts = {
      ignoreSpace: $('#opt-space').checked,
      foldWidth: $('#opt-width').checked,
      regex: $('#opt-regex').checked,
    };
    let terms = $('#search-terms').value.split(/\r?\n/).filter((t) => t.trim() !== '');
    if (!opts.regex) {
      terms = terms.map((t) => {
        let s = Array.from(t).map((c) => normalizeChar(c, opts.foldWidth)).join('');
        if (opts.ignoreSpace) s = s.replace(/\s+/gu, '');
        return s;
      }).filter(Boolean);
    }
    if (!terms.length) return;
    if (opts.regex) {
      for (const t of terms) {
        try { new RegExp(t, 'u'); } catch (err) { alert(`正規表現が正しくありません: ${t}\n${err.message}`); return; }
      }
    }

    setBusy(true);
    const result = $('#search-result');
    let total = 0, hitPages = 0, noTextPages = 0;
    snapshot();
    try {
      for (const p of state.pages) {
        result.textContent = `検索中… ${p.num} / ${state.pages.length} ページ`;
        const page = await state.doc.getPage(p.num);
        const vp = page.getViewport({ scale: 1 });
        const pt = await pageText(page, opts);
        if (!pt.text.trim()) { noTextPages++; continue; }
        let pageHits = 0;
        for (const term of terms) {
          for (const [s, e] of findMatches(pt.text, term, opts)) {
            // Group matched characters by text item, then box each item's span.
            const spans = new Map();
            for (let k = s; k < e; k++) {
              const m = pt.map[k];
              if (!m) continue;
              const sp = spans.get(m.idx) || { c0: Infinity, c1: -Infinity };
              sp.c0 = Math.min(sp.c0, m.ci);
              sp.c1 = Math.max(sp.c1, m.ci + 1);
              spans.set(m.idx, sp);
            }
            const boxes = [];
            for (const [idx, sp] of spans) {
              const it = pt.items[idx];
              const box = itemBox(it, pt.styles[it.fontName], vp, sp.c0, sp.c1);
              if (box.w > 0 && box.h > 0) boxes.push(box);
            }
            for (const box of mergeBoxes(boxes)) {
              if (p.rects.some((r) => sameRect(r, box))) continue;
              p.rects.push({ id: nextId++, ...box, src: 'search' });
            }
            pageHits++;
          }
        }
        if (pageHits) { hitPages++; total += pageHits; drawRects(p); }
      }
      result.textContent = total
        ? `${total} 件見つかりました（${hitPages} ページ）。範囲が合っているか必ず確認してください。`
        : '見つかりませんでした。';
      if (noTextPages) result.textContent += ` ※文字情報のないページが ${noTextPages} ページあります（スキャン画像など）。`;
    } catch (err) {
      console.error(err);
      result.textContent = '検索中にエラーが発生しました: ' + err.message;
    } finally {
      setBusy(false);
      updateUi();
    }
  });

  // ------------------------------------------------------------------
  // Detection: text that exists in the PDF but is covered by a solid box
  // ------------------------------------------------------------------
  // Each character's cell is sampled on a rendered bitmap. Visible text always
  // leaves some "ink" pixels that differ from the background; a cell that is a
  // single flat colour means the character is hidden (black box, white box,
  // text coloured like its background...).
  const DETECT_SCALE = 2; // 144 dpi
  const DETECT_TOLERANCE = 28; // max channel difference treated as "same colour"
  const DETECT_MAX_INK = 0.004; // <0.4% differing pixels = flat cell

  function classifyColor([r, g, b], darkMax, lightMin) {
    if (r <= darkMax && g <= darkMax && b <= darkMax) return 'dark';
    if (r >= lightMin && g >= lightMin && b >= lightMin) return 'light';
    return 'color';
  }

  /** Returns the cell's mean colour if it is flat, otherwise null. */
  function flatColor(img, box) {
    const x0 = Math.max(0, Math.floor(box.x * DETECT_SCALE));
    const y0 = Math.max(0, Math.floor(box.y * DETECT_SCALE));
    const x1 = Math.min(img.width, Math.ceil((box.x + box.w) * DETECT_SCALE));
    const y1 = Math.min(img.height, Math.ceil((box.y + box.h) * DETECT_SCALE));
    if (x1 - x0 < 2 || y1 - y0 < 2) return null;
    const d = img.data;
    let sr = 0, sg = 0, sb = 0, n = 0;
    for (let y = y0; y < y1; y++) {
      for (let x = x0, i = (y * img.width + x0) * 4; x < x1; x++, i += 4) {
        sr += d[i]; sg += d[i + 1]; sb += d[i + 2]; n++;
      }
    }
    const mean = [sr / n, sg / n, sb / n];
    let ink = 0;
    const maxInk = Math.max(0, Math.floor(n * DETECT_MAX_INK));
    for (let y = y0; y < y1; y++) {
      for (let x = x0, i = (y * img.width + x0) * 4; x < x1; x++, i += 4) {
        if (Math.abs(d[i] - mean[0]) > DETECT_TOLERANCE ||
            Math.abs(d[i + 1] - mean[1]) > DETECT_TOLERANCE ||
            Math.abs(d[i + 2] - mean[2]) > DETECT_TOLERANCE) {
          if (++ink > maxInk) return null;
        }
      }
    }
    return mean.map(Math.round);
  }

  async function detectHidden(p, opts) {
    const page = await state.doc.getPage(p.num);
    const vp1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: DETECT_SCALE });
    const canvas = document.createElement('canvas');
    canvas.width = Math.ceil(vp.width);
    canvas.height = Math.ceil(vp.height);
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await page.render({ canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    canvas.width = canvas.height = 0;

    const tc = await page.getTextContent();
    const findings = [];
    tc.items.forEach((it) => {
      if (typeof it.str !== 'string' || !it.str.trim()) return;
      const style = tc.styles[it.fontName];
      const chars = Array.from(it.str);
      let run = null;
      const flush = () => {
        if (run) findings.push(run);
        run = null;
      };
      chars.forEach((c, ci) => {
        if (/\s/u.test(c)) { if (run) run.text += c; return; }
        const cell = itemBox(it, style, vp1, ci, ci + 1, { a: -0.06, c: -0.2 });
        const color = cell.w > 0 && cell.h > 0 ? flatColor(img, cell) : null;
        const kind = color && classifyColor(color, opts.darkMax, opts.lightMin);
        if (!kind || (kind === 'color' && !opts.otherColors)) { flush(); return; }
        if (run && run.kind === kind) {
          run.text += c;
          run.c1 = ci + 1;
        } else {
          flush();
          run = { kind, color, text: c, it, style, c0: ci, c1: ci + 1 };
        }
      });
      flush();
    });
    // Join neighbouring runs (a word is often split into several text items),
    // then drop runs that are only punctuation/symbols.
    const merged = [];
    for (const f of findings) {
      const cur = { kind: f.kind, color: f.color, text: f.text, box: itemBox(f.it, f.style, vp1, f.c0, f.c1) };
      const prev = merged[merged.length - 1];
      if (prev && prev.kind === cur.kind && mergeBoxes([prev.box, cur.box]).length === 1) {
        prev.text += cur.text;
        prev.box = mergeBoxes([prev.box, cur.box])[0];
      } else {
        merged.push(cur);
      }
    }
    return merged
      .map((f) => ({ ...f, text: f.text.normalize('NFKC').trim() }))
      .filter((f) => /[\p{L}\p{N}]/u.test(f.text));
  }

  const KIND_LABEL = { dark: '黒', light: '白', color: '色付き' };

  function drawFindings(p) {
    const z = state.zoom;
    p.overlay.querySelectorAll('.finding').forEach((n) => n.remove());
    for (const f of p.findings || []) {
      const d = document.createElement('div');
      d.className = 'finding';
      d.title = `隠れた文字（${KIND_LABEL[f.kind]}）: ${f.text}`;
      Object.assign(d.style, {
        left: `${f.box.x * z}px`, top: `${f.box.y * z}px`,
        width: `${f.box.w * z}px`, height: `${f.box.h * z}px`,
      });
      p.overlay.append(d);
    }
  }

  $('#detect-btn').addEventListener('click', async () => {
    const opts = {
      darkMax: Number($('#opt-dark').value),
      lightMin: Number($('#opt-light').value),
      otherColors: $('#opt-othercolor').checked,
    };
    const out = $('#detect-result');
    setBusy(true);
    const all = [];
    try {
      for (const p of state.pages) {
        out.textContent = `検査中… ${p.num} / ${state.pages.length} ページ`;
        p.findings = await detectHidden(p, opts);
        drawFindings(p);
        for (const f of p.findings) all.push({ p, f });
      }
      renderDetectResult(all);
    } catch (err) {
      console.error(err);
      out.textContent = '検査中にエラーが発生しました: ' + err.message;
    } finally {
      setBusy(false);
      updateUi();
    }
  });

  function renderDetectResult(all) {
    const out = $('#detect-result');
    out.textContent = '';
    const head = document.createElement('div');
    if (!all.length) {
      head.className = 'ok';
      head.textContent = '隠れた文字は見つかりませんでした。';
      out.append(head);
      const n = document.createElement('div');
      n.className = 'hint';
      n.textContent = '※スキャン画像の上の黒塗りや、文字情報のないページは対象外です。';
      out.append(n);
      return;
    }
    const counts = { dark: 0, light: 0, color: 0 };
    all.forEach(({ f }) => counts[f.kind]++);
    head.className = 'ng';
    head.textContent = `隠れた文字が ${all.length} か所あります（黒 ${counts.dark} / 白 ${counts.light} / 色付き ${counts.color}）`;
    out.append(head);
    const list = document.createElement('ul');
    list.className = 'findings';
    for (const { p, f } of all.slice(0, 200)) {
      const li = document.createElement('li');
      const sw = document.createElement('span');
      sw.className = 'swatch';
      sw.style.background = `rgb(${f.color.join(',')})`;
      li.append(sw, `p.${p.num} ${KIND_LABEL[f.kind]}「${f.text}」`);
      li.addEventListener('click', () => {
        p.el.scrollIntoView({ block: 'start' });
        viewer.scrollTop += f.box.y * state.zoom - 40;
      });
      list.append(li);
    }
    out.append(list);
    const add = document.createElement('button');
    add.textContent = '検知した箇所を黒塗り範囲に追加';
    add.addEventListener('click', () => {
      snapshot();
      for (const p of state.pages) {
        for (const f of p.findings || []) {
          if (!p.rects.some((r) => sameRect(r, f.box))) p.rects.push({ id: nextId++, ...f.box, src: 'detect' });
        }
        drawRects(p);
      }
      updateUi();
    });
    const row = document.createElement('div');
    row.className = 'row';
    row.append(add);
    out.append(row);
  }

  // ------------------------------------------------------------------
  // Export: rasterize + paint black + build a new image-only PDF
  // ------------------------------------------------------------------
  $('#export-btn').addEventListener('click', async () => {
    const count = state.pages.reduce((n, p) => n + p.rects.length, 0);
    if (!count && !confirm('黒塗りが1件もありません。このまま画像化したPDFを作成しますか？')) return;

    const dpi = Number($('#dpi').value);
    const format = $('#format').value;
    const prog = $('#progress');
    const bar = prog.firstElementChild;
    const out = $('#export-result');
    out.innerHTML = '';
    prog.style.display = 'block';
    bar.style.width = '0';
    setBusy(true);

    try {
      const writer = new KuronuriPdfWriter.ImagePdfWriter();
      let reducedPages = 0;
      for (const p of state.pages) {
        const page = await state.doc.getPage(p.num);
        let scale = dpi / 72;
        if (p.w * scale * p.h * scale > MAX_EXPORT_PIXELS) {
          scale = Math.sqrt(MAX_EXPORT_PIXELS / (p.w * p.h));
          reducedPages++;
        }
        const vp = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.ceil(vp.width);
        canvas.height = Math.ceil(vp.height);
        const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: format === 'png' });
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        await page.render({ canvasContext: ctx, viewport: vp, background: '#ffffff' }).promise;

        // Paint the redactions directly into the pixels (rounded outwards).
        ctx.fillStyle = '#000000';
        for (const r of p.rects) {
          const x0 = Math.floor(r.x * scale), y0 = Math.floor(r.y * scale);
          const x1 = Math.ceil((r.x + r.w) * scale), y1 = Math.ceil((r.y + r.h) * scale);
          ctx.fillRect(x0, y0, x1 - x0, y1 - y0);
        }

        const image = format === 'png'
          ? await KuronuriPdfWriter.encodeFlate(canvas)
          : await KuronuriPdfWriter.encodeJpeg(canvas, JPEG_QUALITY);
        canvas.width = canvas.height = 0; // free memory early
        writer.addPage({ widthPt: p.w, heightPt: p.h, image });
        bar.style.width = `${(p.num / state.pages.length) * 90}%`;
      }

      const blob = writer.build();
      const check = await verifyOutput(blob);
      bar.style.width = '100%';

      const name = state.fileName.replace(/\.pdf$/i, '') + '_黒塗り.pdf';
      const url = URL.createObjectURL(blob);
      const ok = check.textItems === 0 && check.annotations === 0 && check.pages === state.pages.length;
      out.innerHTML = '';
      const lines = [
        ['ページ数', `${check.pages}`],
        ['黒塗り', `${count} 件`],
        ['ファイルサイズ', formatBytes(blob.size)],
        ['残っている文字情報', `${check.textItems} 件`],
        ['注釈・フォーム', `${check.annotations} 件`],
      ];
      const status = document.createElement('div');
      status.className = ok ? 'ok' : 'ng';
      status.textContent = ok ? '✓ 検証OK：文字情報は含まれていません' : '✗ 検証で問題が見つかりました';
      out.append(status);
      for (const [k, v] of lines) {
        const d = document.createElement('div');
        d.textContent = `${k}: ${v}`;
        out.append(d);
      }
      if (reducedPages) {
        const d = document.createElement('div');
        d.textContent = `※大きいページ ${reducedPages} 枚は解像度を下げて出力しました。`;
        out.append(d);
      }
      if (ok) {
        const a = document.createElement('a');
        a.className = 'download';
        a.href = url;
        a.download = name;
        a.textContent = 'ダウンロード';
        out.append(a);
        const note = document.createElement('div');
        note.className = 'hint';
        note.textContent = '保存したPDFを開き、黒塗り位置を最終確認してください。';
        out.append(note);
      }
    } catch (err) {
      console.error(err);
      out.innerHTML = '';
      const d = document.createElement('div');
      d.className = 'ng';
      d.textContent = '作成に失敗しました: ' + err.message;
      out.append(d);
    } finally {
      setBusy(false);
      setTimeout(() => (prog.style.display = 'none'), 600);
      updateUi();
    }
  });

  /** Re-open the generated PDF and make sure no text / annotations survived. */
  async function verifyOutput(blob) {
    const data = new Uint8Array(await blob.arrayBuffer());
    const doc = await pdfjsLib.getDocument({ ...DOC_OPTIONS, data }).promise;
    let textItems = 0, annotations = 0;
    try {
      for (let i = 1; i <= doc.numPages; i++) {
        const page = await doc.getPage(i);
        const tc = await page.getTextContent();
        textItems += tc.items.filter((it) => typeof it.str === 'string' && it.str.trim() !== '').length;
        annotations += (await page.getAnnotations()).length;
      }
      return { pages: doc.numPages, textItems, annotations };
    } finally {
      await doc.loadingTask.destroy();
    }
  }

  function formatBytes(n) {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  // ------------------------------------------------------------------
  // UI helpers
  // ------------------------------------------------------------------
  function setBusy(b) {
    state.busy = b;
    updateUi();
  }
  function updateUi() {
    const loaded = !!state.doc;
    const count = state.pages.reduce((n, p) => n + p.rects.length, 0);
    const searchCount = state.pages.reduce((n, p) => n + p.rects.filter((r) => r.src !== 'manual').length, 0);
    $('#rect-count').textContent = `黒塗り: ${count} 件`;
    $('#export-btn').disabled = !loaded || state.busy;
    $('#search-btn').disabled = !loaded || state.busy;
    $('#detect-btn').disabled = !loaded || state.busy;
    $('#open-btn').disabled = state.busy;
    $('#undo-btn').disabled = !state.undo.length || state.busy;
    $('#clear-all-btn').disabled = !count || state.busy;
    $('#clear-search-btn').disabled = !searchCount || state.busy;
  }

  // License dialog
  $('#license-btn').addEventListener('click', () => {
    const body = $('#license-body');
    if (!body.childElementCount) {
      for (const l of LICENSES) {
        const h = document.createElement('h3');
        h.textContent = `${l.name}${l.version ? ' ' + l.version : ''} — ${l.license}`;
        const pre = document.createElement('pre');
        pre.textContent = l.text;
        body.append(h);
        if (l.note) {
          const p = document.createElement('p');
          p.className = 'hint';
          p.textContent = l.note;
          body.append(p);
        }
        body.append(pre);
      }
    }
    $('#license-dlg').showModal();
  });
  $('#license-close').addEventListener('click', () => $('#license-dlg').close());

  updateUi();
  document.documentElement.dataset.ready = '1';
})().catch((err) => {
  console.error(err);
  document.documentElement.dataset.ready = 'error';
  alert('初期化に失敗しました。対応ブラウザ（最新の Chrome / Edge / Firefox / Safari）で開いてください。\n' + err);
});
