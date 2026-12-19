// OWNER: Motion & Render team. Public API of the render stage. Keep these signatures; add options freely.
import type { Timeline } from '../core/types.js';
import { renderVideo as encodeVideo, type EncodeOptions } from './encode.js';

export interface RenderOptions extends Omit<EncodeOptions, 'output' | 'mode'> {
  output: string;
  /** burn = captions composited onto the source video (MP4, audio kept).
   *  overlay = captions only on transparency (.mov ProRes 4444 or .webm VP9 alpha) for editors. */
  mode: 'burn' | 'overlay';
  crf?: number;
  fromMs?: number;
  toMs?: number;
  /** 0..1 (1 once ffmpeg has finished writing the file). */
  onProgress?: (pct: number) => void;
}

/** Pure: animation state of one word at time tMs. */
export { wordState, ANIMATION_STYLES, ENTER_MS, EXIT_MS, LEAD_MS, activeGroups } from './animate.js';
/** Draw every visible caption at tMs on a 2D context (works with @napi-rs/canvas and the browser). */
export { drawFrame, isFrameEmpty, type DrawOptions } from './draw.js';
/** Write a self-contained HTML player (video + live canvas captions) for review. Returns the HTML path. */
export { writePreview, type PreviewOptions, type FontFileSpec } from './preview.js';
export type { RenderStats } from './encode.js';
/** Depth (text behind the speaker): plan words against person mattes, and turn mattes into masks. */
export { planDepth, matteMasks, depthStrength, type DepthPlan, type DepthWordPlan } from './depth.js';

/** Render the captions to video with ffmpeg (fonts must already be registered with @napi-rs/canvas). */
export function renderVideo(timeline: Timeline, opts: RenderOptions): Promise<void> {
  return encodeVideo(timeline, opts);
}
/** Readability floor for dim (ghost) words: sample the source under them, then plan opacity/halo per word. */
export { planGhostContrast, ghostContrast, type GhostPlan, type GhostGroupPlan, type Backdrop } from './contrast.js';
export { sampleBackdrop } from './backdrop.js';
