// Mock person matte (MatteSource) for tests and proofs, until vision's openMattes lands: a
// head-and-shoulders silhouette, anti-aliased (1 px ramp at matte resolution), moving smoothly by
// sub-pixel steps so crawl/pop at a letter edge would show.
import type { MatteSource } from '../../src/core/types.js';

export interface MockMatteOptions {
  /** Video size (silhouette geometry is given in video pixels). */
  videoWidth: number;
  videoHeight: number;
  /** Matte resolution. Default: ¼ of the video. */
  width?: number;
  height?: number;
  /** Silhouette centre x (video px) at tMs. Default: still at 40 % of the width. */
  x?: (tMs: number) => number;
  /** Shoulder-line y (video px). Default 62 % of the height. */
  shoulderY?: number;
  /** Head radius (video px). Default 11 % of the short side. */
  headR?: number;
  /** Time spans with a matte (null outside). Default: always. */
  spans?: Array<{ fromMs: number; toMs: number }>;
}

export function mockMatte(o: MockMatteOptions): MatteSource & { calls: number } {
  const VW = o.videoWidth;
  const VH = o.videoHeight;
  const mw = o.width ?? Math.round(VW / 4);
  const mh = o.height ?? Math.round(VH / 4);
  const sx = mw / VW;
  const sy = mh / VH;
  const short = Math.min(VW, VH);
  const headR = (o.headR ?? short * 0.11) * sx;
  const shoulderY = (o.shoulderY ?? VH * 0.62) * sy;
  const xAt = o.x ?? (() => VW * 0.4);
  const buf = new Uint8Array(mw * mh);
  const src = {
    width: mw,
    height: mh,
    calls: 0,
    at(tMs: number): Uint8Array | null {
      src.calls++;
      if (o.spans && !o.spans.some((s) => tMs >= s.fromMs && tMs < s.toMs)) return null;
      const cx = xAt(tMs) * sx;
      const headCy = shoulderY - headR * 1.9;
      // Shoulders: a wide ellipse whose top is the shoulder line, running off the bottom.
      const bodyRx = headR * 3.4;
      const bodyRy = headR * 3.2;
      const bodyCy = shoulderY + bodyRy;
      for (let y = 0; y < mh; y++) {
        for (let x = 0; x < mw; x++) {
          const px = x + 0.5;
          const py = y + 0.5;
          const dh = (Math.hypot((px - cx) / headR, (py - headCy) / (headR * 1.25)) - 1) * headR;
          const db = (Math.hypot((px - cx) / bodyRx, (py - bodyCy) / bodyRy) - 1) * Math.min(bodyRx, bodyRy);
          const neck = Math.abs(px - cx) < headR * 0.55 && py > headCy && py < shoulderY + 2 ? -1 : 1;
          const d = Math.min(dh, db, neck);
          buf[y * mw + x] = Math.round(255 * Math.min(1, Math.max(0, 0.5 - d)));
        }
      }
      return buf;
    },
    close() {},
  };
  return src;
}
