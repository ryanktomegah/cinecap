/**
 * Draw worker for renderVideo: draws the frames it is sent with the shared frameDrawer and posts
 * the pixels straight to the ffmpeg feeder (a MessagePort), which writes them in frame order.
 * Fonts need no setup: @napi-rs/canvas keeps one font collection per process, so families layout
 * registered on the main thread are here too (checked: byte-identical text).
 */
import { parentPort, workerData, type MessagePort } from 'node:worker_threads';
import type { MatteRef, MatteSource, Timeline } from '../core/types.js';
import type { GhostPlan } from './contrast.js';
import type { DepthPlan } from './depth.js';
import type { PxRect } from './draw.js';
import { openTimelineMattes } from './encode.js';
import { frameDrawer, matteFingerprint } from './frames.js';

interface Init {
  timeline: Timeline;
  box: PxRect;
  plan: DepthPlan | null;
  mattesRef: MatteRef | null;
  ghost: GhostPlan | null;
  invert?: boolean;
  port: MessagePort;
}

const { timeline, box, plan, mattesRef, ghost, invert, port } = workerData as Init;
const parent = parentPort!;
let mattes: MatteSource | null = null;
if (plan && mattesRef) mattes = await openTimelineMattes(mattesRef);
const draw = frameDrawer(timeline, box, plan && mattes ? { plan, mattes } : undefined, ghost ?? undefined, invert ?? false);

parent.on('message', (m: { seq: number; t: number } | { type: 'close' }) => {
  if ('type' in m) {
    mattes?.close();
    port.close();
    parent.close();
    return;
  }
  const d0 = performance.now();
  const px = draw(m.t);
  const buf = px.buffer as ArrayBuffer;
  port.postMessage({ seq: m.seq, buf }, [buf]);
  parent.postMessage({ type: 'drawn', ms: performance.now() - d0 });
});
parent.postMessage({ type: 'ready', fingerprint: mattes && mattesRef ? matteFingerprint(mattes, mattesRef.spans) : null });
