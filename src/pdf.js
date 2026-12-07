// Minimal PDF writer: one JPEG per page, scaled to the page width and top-aligned.
// Used when Chrome cannot print to PDF (regular headed Chrome); the result is an image PDF.

function jpegInfo(buf) {
  if (buf[0] !== 0xff || buf[1] !== 0xd8) throw new Error('not a JPEG');
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    // SOF0..SOF15 except DHT(C4), JPG(C8), DAC(CC)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7), components: buf[i + 9] };
    }
    i += 2 + len;
  }
  throw new Error('JPEG size not found');
}

// tiles: [{ data: base64 jpeg, cssW, cssH }], page size in inches.
export function imagesToPdf(tiles, pageWIn, pageHIn) {
  const PW = +(pageWIn * 72).toFixed(2);
  const PH = +(pageHIn * 72).toFixed(2);
  const chunks = [];
  const offsets = [];
  let length = 0;
  const write = (b) => { const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1'); chunks.push(buf); length += buf.length; };
  const obj = (n, parts) => { offsets[n] = length; write(`${n} 0 obj\n`); for (const p of parts) write(p); write('\nendobj\n'); };

  write('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n');
  const pageIds = tiles.map((_, i) => 3 + i * 3);
  obj(1, ['<< /Type /Catalog /Pages 2 0 R >>']);
  obj(2, [`<< /Type /Pages /Count ${tiles.length} /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] >>`]);
  tiles.forEach((t, i) => {
    const img = Buffer.from(t.data, 'base64');
    const { width, height, components } = jpegInfo(img);
    const pageId = 3 + i * 3, contentId = pageId + 1, imageId = pageId + 2;
    const drawW = PW;
    const drawH = Math.min(PH, +(PW * (t.cssH / t.cssW)).toFixed(2));
    const content = `q ${drawW} 0 0 ${drawH} 0 ${(PH - drawH).toFixed(2)} cm /Im${i} Do Q`;
    obj(pageId, [`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /XObject << /Im${i} ${imageId} 0 R >> >> /Contents ${contentId} 0 R >>`]);
    obj(contentId, [`<< /Length ${content.length} >>\nstream\n${content}\nendstream`]);
    obj(imageId, [
      `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /${components === 1 ? 'DeviceGray' : components === 4 ? 'DeviceCMYK' : 'DeviceRGB'} /BitsPerComponent 8 /Filter /DCTDecode /Length ${img.length} >>\nstream\n`,
      img,
      '\nendstream',
    ]);
  });
  const total = 3 + tiles.length * 3;
  const xref = length;
  write(`xref\n0 ${total}\n0000000000 65535 f \n`);
  for (let n = 1; n < total; n++) write(`${String(offsets[n]).padStart(10, '0')} 00000 n \n`);
  write(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.concat(chunks);
}
