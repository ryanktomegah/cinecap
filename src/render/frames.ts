/**
 * One frame drawer, shared by renderVideo's main thread and its draw workers so both produce the
 * same bytes: a canvas the size of the caption rectangle, translated so drawFrame works in video
 * pixels, read back as straight RGBA (getImageData un-premultiplies natively).
 */
import { createCanvas } from '@napi-rs/canvas';
import type { MatteSource, Timeline } from '../core/types.js';
import type { GhostPlan } from './contrast.js';
import { matteMasks, type DepthPlan } from './depth.js';
import { drawFrame, type DrawOptions, type PxRect } from './draw.js';

export function frameDrawer(
  timeline: Timeline,
  box: PxRect,
  depth?: { plan: DepthPlan; mattes: MatteSource },
  ghost?: GhostPlan,
  /** Burn with 'invert' key words: each frame is the caption rectangle, then its invert mask under it. */
  invert = false,
): (tMs: number) => Uint8Array {
  const { width: W, height: H } = timeline.video;
  const canvas = createCanvas(box.w, box.h);
  const ctx = canvas.getContext('2d');
  const opts: DrawOptions = { createLayer: (w: number, h: number) => createCanvas(w, h) };
  if (ghost) opts.ghost = ghost;
  if (depth) {
    opts.depth = { plan: depth.plan, mask: matteMasks(depth.mattes, createCanvas, { ...box, videoW: W, videoH: H }) };
  }
  if (invert) {
    const maskCanvas = createCanvas(box.w, box.h);
    const mctx = maskCanvas.getContext('2d');
    const size = box.w * box.h * 4;
    return (tMs) => {
      const out = new Uint8Array(size * 2);
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, box.w, box.h);
      ctx.setTransform(1, 0, 0, 1, -box.x, -box.y);
      drawFrame(ctx, timeline, tMs, { ...opts, invertPass: 'skip' });
      out.set(ctx.getImageData(0, 0, box.w, box.h).data, 0);
      mctx.setTransform(1, 0, 0, 1, 0, 0);
      mctx.clearRect(0, 0, box.w, box.h);
      mctx.setTransform(1, 0, 0, 1, -box.x, -box.y);
      drawFrame(mctx, timeline, tMs, { ...opts, invertPass: 'mask' });
      out.set(mctx.getImageData(0, 0, box.w, box.h).data, size);
      return out;
    };
  }
  return (tMs) => {
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, box.w, box.h);
    ctx.setTransform(1, 0, 0, 1, -box.x, -box.y); // video pixels → caption rectangle
    drawFrame(ctx, timeline, tMs, opts);
    // getImageData's buffer is native-backed (not transferable): one copy to hand it over.
    return new Uint8Array(ctx.getImageData(0, 0, box.w, box.h).data);
  };
}

/**
 * Fingerprint of a matte source: FNV-1a over its frames at the middle of (up to) three spans.
 * Draw workers open timeline.mattes themselves; a source the caller passed in is used for them
 * only when both fingerprints agree (otherwise drawing stays on the main thread).
 */
export function matteFingerprint(mattes: MatteSource, spans: ReadonlyArray<{ fromMs: number; toMs: number }>): string {
  let h = 0x811c9dc5;
  const mix = (v: number) => {
    h ^= v;
    h = Math.imul(h, 0x01000193) >>> 0;
  };
  mix(mattes.width);
  mix(mattes.height);
  for (const sp of spans.slice(0, 3)) {
    const m = mattes.at((sp.fromMs + sp.toMs) / 2);
    if (!m) {
      mix(0xffff);
      continue;
    }
    for (let i = 0; i < m.length; i++) mix(m[i]!);
  }
  return h.toString(16);
}
