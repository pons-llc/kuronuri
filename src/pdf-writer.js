/*
 * kuronuri - image-only PDF writer
 * SPDX-License-Identifier: MIT
 *
 * Builds a brand-new PDF whose pages each contain exactly one raster image.
 * Nothing from the source PDF (text, fonts, metadata, annotations, forms,
 * attachments, JavaScript, bookmarks, hidden layers...) is copied over.
 */
(function (global) {
  'use strict';

  const enc = new TextEncoder();
  const fmt = (n) => String(Math.round(n * 1000) / 1000);

  function randomHex(bytes) {
    const a = new Uint8Array(bytes);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  }

  class ImagePdfWriter {
    constructor() {
      this.pages = [];
    }

    /**
     * @param {{widthPt:number, heightPt:number,
     *          image:{bytes:Uint8Array, width:number, height:number,
     *                 filter:'DCTDecode'|'FlateDecode'}}} page
     */
    addPage(page) {
      this.pages.push(page);
    }

    /** @returns {Blob} */
    build() {
      const chunks = [];
      const offsets = [];
      let length = 0;
      const push = (data) => {
        const b = typeof data === 'string' ? enc.encode(data) : data;
        chunks.push(b);
        length += b.length;
      };
      const begin = (num) => {
        offsets[num] = length;
        push(`${num} 0 obj\n`);
      };

      // 1: Catalog, 2: Pages, then per page i: 3+3i Page, 4+3i Contents, 5+3i Image
      const n = this.pages.length;
      const pageObj = (i) => 3 + 3 * i;
      const totalObjs = 3 + 3 * n; // including object 0

      push('%PDF-1.7\n');
      push(new Uint8Array([0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a])); // binary marker

      begin(1);
      push('<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

      begin(2);
      const kids = this.pages.map((_, i) => `${pageObj(i)} 0 R`).join(' ');
      push(`<< /Type /Pages /Kids [${kids}] /Count ${n} >>\nendobj\n`);

      this.pages.forEach((p, i) => {
        const po = pageObj(i);
        const w = fmt(p.widthPt);
        const h = fmt(p.heightPt);

        begin(po);
        push(
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${w} ${h}] ` +
            `/Resources << /XObject << /Im0 ${po + 2} 0 R >> >> ` +
            `/Contents ${po + 1} 0 R >>\nendobj\n`
        );

        const content = enc.encode(`q ${w} 0 0 ${h} 0 0 cm /Im0 Do Q\n`);
        begin(po + 1);
        push(`<< /Length ${content.length} >>\nstream\n`);
        push(content);
        push('\nendstream\nendobj\n');

        const img = p.image;
        begin(po + 2);
        push(
          `<< /Type /XObject /Subtype /Image /Width ${img.width} /Height ${img.height} ` +
            `/ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /${img.filter} ` +
            `/Length ${img.bytes.length} >>\nstream\n`
        );
        push(img.bytes);
        push('\nendstream\nendobj\n');
      });

      const xrefOffset = length;
      let xref = `xref\n0 ${totalObjs}\n0000000000 65535 f \n`;
      for (let i = 1; i < totalObjs; i++) {
        xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
      }
      push(xref);
      const id = randomHex(16);
      push(
        `trailer\n<< /Size ${totalObjs} /Root 1 0 R /ID [<${id}> <${id}>] >>\n` +
          `startxref\n${xrefOffset}\n%%EOF\n`
      );

      return new Blob(chunks, { type: 'application/pdf' });
    }
  }

  /** Encode a canvas as a JPEG image for DCTDecode. */
  async function encodeJpeg(canvas, quality) {
    const blob = await new Promise((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('JPEG encode failed'))), 'image/jpeg', quality)
    );
    return {
      bytes: new Uint8Array(await blob.arrayBuffer()),
      width: canvas.width,
      height: canvas.height,
      filter: 'DCTDecode',
    };
  }

  /** Encode a canvas losslessly (RGB + zlib) for FlateDecode. */
  async function encodeFlate(canvas) {
    const ctx = canvas.getContext('2d');
    const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const rgb = new Uint8Array(width * height * 3);
    for (let s = 0, d = 0; s < data.length; s += 4, d += 3) {
      rgb[d] = data[s];
      rgb[d + 1] = data[s + 1];
      rgb[d + 2] = data[s + 2];
    }
    const stream = new Blob([rgb]).stream().pipeThrough(new CompressionStream('deflate'));
    const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
    return { bytes, width, height, filter: 'FlateDecode' };
  }

  global.KuronuriPdfWriter = { ImagePdfWriter, encodeJpeg, encodeFlate };
})(globalThis);
