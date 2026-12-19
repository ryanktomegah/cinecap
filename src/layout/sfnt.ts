// OWNER: Typography team. Minimal, dependency-free reader for the few sfnt (TTF/OTF) fields the
// font registry needs: typographic family name, weight class, italic flag and the `wght` axis
// range of variable fonts. Knowing these lets us register every face with explicit
// `{ weight, style }` descriptors, so the canvas picks real faces and never synthesises
// bold/italic (which it does silently for single-weight families such as Anton).

export interface SfntInfo {
  /** Typographic family (name ID 16), else legacy family (name ID 1). */
  family: string;
  /** OS/2 usWeightClass (400 when missing). */
  weight: number;
  italic: boolean;
  /** [min, max] of the `wght` axis for variable fonts, else null. */
  weightRange: [number, number] | null;
}

interface TableRecord {
  offset: number;
  length: number;
}

function tables(buf: Buffer): Map<string, TableRecord> {
  const out = new Map<string, TableRecord>();
  const sig = buf.readUInt32BE(0);
  // 0x00010000 TrueType, 'OTTO' CFF, 'true' legacy Apple.
  if (sig !== 0x00010000 && sig !== 0x4f54544f && sig !== 0x74727565) {
    throw new Error('not a single-font sfnt file (TTC collections are not supported)');
  }
  const numTables = buf.readUInt16BE(4);
  for (let i = 0; i < numTables; i++) {
    const rec = 12 + i * 16;
    const tag = buf.toString('latin1', rec, rec + 4);
    out.set(tag, { offset: buf.readUInt32BE(rec + 8), length: buf.readUInt32BE(rec + 12) });
  }
  return out;
}

function decodeUtf16BE(buf: Buffer, start: number, length: number): string {
  let s = '';
  for (let i = 0; i + 1 < length; i += 2) s += String.fromCharCode(buf.readUInt16BE(start + i));
  return s;
}

function readName(buf: Buffer, t: TableRecord | undefined, wanted: number): string | null {
  if (!t) return null;
  const count = buf.readUInt16BE(t.offset + 2);
  const strOff = t.offset + buf.readUInt16BE(t.offset + 4);
  let best: { score: number; value: string } | null = null;
  for (let i = 0; i < count; i++) {
    const r = t.offset + 6 + i * 12;
    const platform = buf.readUInt16BE(r);
    const encoding = buf.readUInt16BE(r + 2);
    const language = buf.readUInt16BE(r + 4);
    const nameId = buf.readUInt16BE(r + 6);
    if (nameId !== wanted) continue;
    const len = buf.readUInt16BE(r + 8);
    const off = strOff + buf.readUInt16BE(r + 10);
    let value: string;
    let score: number;
    if (platform === 3 && (encoding === 1 || encoding === 10)) {
      value = decodeUtf16BE(buf, off, len);
      score = language === 0x409 ? 3 : 2;
    } else if (platform === 0) {
      value = decodeUtf16BE(buf, off, len);
      score = 2;
    } else if (platform === 1 && encoding === 0) {
      value = buf.toString('latin1', off, off + len);
      score = 1;
    } else {
      continue;
    }
    if (!best || score > best.score) best = { score, value };
  }
  return best ? best.value.trim() : null;
}

export function readSfnt(buf: Buffer): SfntInfo {
  const t = tables(buf);
  const family = readName(buf, t.get('name'), 16) ?? readName(buf, t.get('name'), 1);
  if (!family) throw new Error('font has no family name');

  let weight = 400;
  let italic = false;
  const os2 = t.get('OS/2');
  if (os2 && os2.length >= 64) {
    weight = buf.readUInt16BE(os2.offset + 4) || 400;
    const fsSelection = buf.readUInt16BE(os2.offset + 62);
    italic = (fsSelection & 0x1) !== 0 || (fsSelection & 0x200) !== 0; // ITALIC or OBLIQUE
  }
  const head = t.get('head');
  if (head && !italic) italic = (buf.readUInt16BE(head.offset + 44) & 0x2) !== 0; // macStyle italic

  let weightRange: [number, number] | null = null;
  const fvar = t.get('fvar');
  if (fvar) {
    const axesOff = fvar.offset + buf.readUInt16BE(fvar.offset + 4);
    const axisCount = buf.readUInt16BE(fvar.offset + 8);
    const axisSize = buf.readUInt16BE(fvar.offset + 10);
    for (let i = 0; i < axisCount; i++) {
      const a = axesOff + i * axisSize;
      if (buf.toString('latin1', a, a + 4) !== 'wght') continue;
      const min = buf.readInt32BE(a + 4) / 65536;
      const max = buf.readInt32BE(a + 12) / 65536;
      weightRange = [Math.round(min), Math.round(max)];
    }
  }
  return { family, weight, italic, weightRange };
}
