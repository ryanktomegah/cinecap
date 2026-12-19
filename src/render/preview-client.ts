// OWNER: Motion & Render team. Browser entry of the web preview (bundled by esbuild into an IIFE).
// Reads window.__CINECAP__ (set by timeline.js, so the page works from file:// where fetch is blocked),
// draws captions on a canvas over the <video> with the same drawFrame used for the final render.

import type { AnimationStyle, Timeline } from '../core/types.js';
import { ANIMATION_STYLES } from './animate.js';
import type { GhostPlan } from './contrast.js';
import type { DepthPlan } from './depth.js';
import { drawFrame, type DrawOptions } from './draw.js';

interface PreviewData {
  timeline: Timeline;
  fonts: { family: string; weight: number; style: 'normal' | 'italic' }[];
  /** See PreviewDepth in preview.ts (null: no word of this timeline can go behind). */
  depth: null | { unavailable: string; inRender: boolean } | { plan: DepthPlan; frameMs: number; width: number; height: number; frames: number[] };
  /** Dim-word readability floor (contrast.ts), null when the background could not be sampled. */
  ghost?: GhostPlan | null;
}

/**
 * Depth for drawFrame: the plan from Node and one matte PNG per needed video frame (alpha = matte).
 * Images from file:// taint a canvas, which only forbids reading pixels back; compositing them
 * (destination-out) is allowed, and that is all drawFrame does with them.
 */
async function loadDepth(
  d: PreviewData['depth'],
  progress: (done: number, total: number) => void,
): Promise<{ depth: NonNullable<DrawOptions['depth']> } | { unavailable: string; inRender: boolean } | null> {
  if (!d) return null;
  if ('unavailable' in d) return d;
  const imgs = new Map<number, HTMLImageElement>();
  let done = 0;
  let failed = 0;
  progress(0, d.frames.length);
  await Promise.all(
    d.frames.map(
      (k) =>
        new Promise<void>((ok) => {
          const img = new Image();
          img.onload = () => {
            imgs.set(k, img);
            progress(++done, d.frames.length);
            ok();
          };
          img.onerror = () => {
            failed++;
            ok();
          };
          img.src = `depth/m${k}.png`;
        }),
    ),
  );
  if (failed) return { unavailable: `${failed} of ${d.frames.length} matte frames failed to load`, inRender: true };
  const { frameMs, width, height } = d;
  return {
    depth: {
      plan: d.plan,
      // The render samples mattes at whole video frames: use the frame on screen at tMs.
      mask: (tMs) => {
        const img = imgs.get(Math.floor(tMs / frameMs + 0.01));
        return img ? { image: img, sx: 0, sy: 0, sw: width, sh: height } : null;
      },
    },
  };
}

declare global {
  interface Window {
    __CINECAP__?: PreviewData;
  }
}

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`#${id} missing`);
  return el as T;
};

function fmt(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${(s - m * 60).toFixed(2).padStart(5, '0')}`;
}

async function main(): Promise<void> {
  const data = window.__CINECAP__;
  if (!data) throw new Error('timeline.js did not load');
  const tl = data.timeline;
  const W = tl.video.width;
  const H = tl.video.height;
  const durMs = tl.video.durationMs;
  const frameMs = 1000 / (tl.video.fps || 30);

  const stage = $<HTMLDivElement>('stage');
  const video = $<HTMLVideoElement>('video');
  const canvas = $<HTMLCanvasElement>('captions');
  const play = $<HTMLButtonElement>('play');
  const scrub = $<HTMLInputElement>('scrub');
  const time = $<HTMLSpanElement>('time');
  const styleSel = $<HTMLSelectElement>('style');
  const ghostBox = $<HTMLInputElement>('ghost');
  const note = $<HTMLDivElement>('note');
  const depthBox = $<HTMLInputElement>('depth');
  const depthBadge = $<HTMLDivElement>('depthBadge');
  let depth: DrawOptions['depth'];
  let depthOn = true;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D canvas unavailable');

  const viewport = $<HTMLDivElement>('viewport');
  const fit = (): void => {
    // Largest W:H box that fits the viewport (CSS aspect-ratio alone distorts when width-bound).
    const k = Math.min(viewport.clientWidth / W, viewport.clientHeight / H);
    stage.style.width = `${Math.floor(W * k)}px`;
    stage.style.height = `${Math.floor(H * k)}px`;
  };
  fit();
  scrub.max = String(durMs);

  // "As authored" (default) keeps each caption's own animation (per-group director styles);
  // picking a style overrides every caption.
  let animation: AnimationStyle | undefined;
  {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = `as authored (${tl.style.animation})`;
    o.selected = true;
    styleSel.append(o);
  }
  for (const a of ANIMATION_STYLES) {
    const o = document.createElement('option');
    o.value = a;
    o.textContent = a;
    styleSel.append(o);
  }
  // Ghost toggle: show upcoming words dim (style.upcoming = 'ghost') or hide them until spoken.
  // No override until the toggle is used (groups keep their own ghost setting).
  let upcoming: 'hidden' | 'ghost' | undefined;
  ghostBox.checked = tl.style.upcoming === 'ghost';

  // Video missing (moved file, blocked file:// access): keep the captions playable on a clock.
  let virtual = false;
  let vStart = 0;
  let vAt = 0;
  let vPlaying = false;
  const nowMs = (): number => {
    if (!virtual) return video.currentTime * 1000;
    return vPlaying ? Math.min(durMs, vAt + performance.now() - vStart) : vAt;
  };

  let lastT = 0;
  const render = (tMs: number): void => {
    lastT = tMs;
    const dpr = window.devicePixelRatio || 1;
    const cw = Math.round(stage.clientWidth * dpr);
    const ch = Math.round(stage.clientHeight * dpr);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw;
      canvas.height = ch;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    ctx.setTransform(cw / W, 0, 0, ch / H, 0, 0);
    drawFrame(ctx, tl, tMs, { animation, upcoming, ...(depth && depthOn ? { depth } : {}), ...(data.ghost ? { ghost: data.ghost } : {}) });
    if (document.activeElement !== scrub) scrub.value = String(Math.round(tMs));
    time.textContent = `${fmt(tMs)} / ${fmt(durMs)}`;
  };

  const isPlaying = (): boolean => (virtual ? vPlaying : !video.paused && !video.ended);
  const syncButton = (): void => {
    play.textContent = isPlaying() ? 'Pause' : 'Play';
    play.setAttribute('aria-pressed', String(isPlaying()));
  };

  // Frame-accurate sync: draw for the exact frame the compositor presents.
  const hasRvfc = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
  if (hasRvfc) {
    const onFrame = (_now: number, meta: VideoFrameCallbackMetadata): void => {
      if (!virtual) render(meta.mediaTime * 1000);
      video.requestVideoFrameCallback(onFrame);
    };
    video.requestVideoFrameCallback(onFrame);
  }
  const tick = (): void => {
    if (virtual || !hasRvfc) {
      if (isPlaying() || virtual) render(nowMs());
      if (virtual && vPlaying && nowMs() >= durMs) {
        vPlaying = false;
        vAt = durMs;
        syncButton();
      }
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);

  video.addEventListener('error', () => {
    virtual = true;
    note.hidden = false;
    note.textContent = `Video not found or not readable (${video.currentSrc || video.src}). Captions play on their own clock.`;
    render(0);
  });
  for (const ev of ['play', 'pause', 'ended']) video.addEventListener(ev, syncButton);
  video.addEventListener('seeked', () => render(nowMs()));
  video.addEventListener('loadeddata', () => render(nowMs()));

  const togglePlay = (): void => {
    if (virtual) {
      if (vPlaying) {
        vAt = nowMs();
        vPlaying = false;
      } else {
        if (vAt >= durMs) vAt = 0;
        vStart = performance.now();
        vPlaying = true;
      }
      syncButton();
      return;
    }
    if (video.paused || video.ended) void video.play();
    else video.pause();
  };
  const seek = (ms: number): void => {
    const t = Math.max(0, Math.min(durMs, ms));
    if (virtual) {
      vAt = t;
      vStart = performance.now();
      render(t);
    } else {
      video.currentTime = t / 1000;
      render(t); // immediate feedback while the decoder seeks
    }
  };

  play.addEventListener('click', togglePlay);
  scrub.addEventListener('input', () => seek(Number(scrub.value)));
  styleSel.addEventListener('change', () => {
    animation = styleSel.value ? (styleSel.value as AnimationStyle) : undefined;
    render(lastT);
  });
  ghostBox.addEventListener('change', () => {
    upcoming = ghostBox.checked ? 'ghost' : 'hidden';
    render(lastT);
  });
  depthBox.addEventListener('change', () => {
    depthOn = depthBox.checked;
    render(lastT);
  });
  canvas.addEventListener('click', togglePlay);
  window.addEventListener('keydown', (e) => {
    if (e.target instanceof HTMLSelectElement) return;
    if (e.target instanceof HTMLInputElement && e.target.type === 'checkbox' && e.key === ' ') return;
    if (e.key === ' ') {
      e.preventDefault();
      togglePlay();
    } else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      e.preventDefault();
      if (isPlaying()) togglePlay();
      seek(nowMs() + (e.key === 'ArrowRight' ? 1 : -1) * (e.shiftKey ? 1000 : frameMs));
    }
  });
  new ResizeObserver(() => {
    fit();
    render(lastT);
  }).observe(viewport);

  // Draw only once the caption fonts are really loaded (else the fallback font flashes).
  await Promise.all(
    data.fonts.map((f) =>
      document.fonts.load(`${f.style === 'italic' ? 'italic ' : ''}${f.weight} 48px "${f.family}"`).catch(() => []),
    ),
  );
  // Depth: never silently differ from the render. Either the real cutout, or a visible badge.
  const showBadge = (text: string, why = ''): void => {
    depthBadge.hidden = false;
    depthBadge.textContent = text;
    depthBadge.title = why;
  };
  const dl = await loadDepth(data.depth, (n, total) => {
    if (n < total) showBadge(`Loading depth ${n}/${total}`);
  });
  depthBadge.hidden = true;
  if (dl && 'depth' in dl) {
    depth = dl.depth;
    $<HTMLLabelElement>('depthToggle').hidden = false;
  } else if (dl) {
    // inRender false: the render has no mattes either, so the two agree (every word in front).
    showBadge(dl.inRender ? 'Depth not shown in preview' : 'Depth off: no person mattes', dl.unavailable);
    console.warn(`[cinecap preview] depth not shown: ${dl.unavailable}`);
  }
  render(nowMs());
  void document.fonts.ready.then(() => render(lastT));
  syncButton();
}

main().catch((e: unknown) => {
  const note = document.getElementById('note');
  if (note) {
    note.hidden = false;
    note.textContent = `Preview error: ${e instanceof Error ? e.message : String(e)}`;
  }
  console.error(e);
});
