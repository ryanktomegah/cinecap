import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, parse, resolve } from 'node:path';
import { toSrt, toVtt } from './core/export.js';
import {
  DEFAULT_GROUPING,
  DEFAULT_STYLE,
  SOCIAL_SAFE_AREA,
  type CaptionGroup,
  type EmphasisProvider,
  type GroupingOptions,
  type MatteSource,
  type SceneAnalysis,
  type StyleOptions,
  type Timeline,
  type Transcript,
} from './core/types.js';
import { layoutGroups, registerFonts } from './layout/index.js';
import { renderVideo, writePreview } from './render/index.js';
import { groupStyle, showsWholeGroup, wordAppearMs } from './render/animate.js';
import { depthBlocked } from './render/depth.js';
import {
  applyFixes,
  direct,
  groupWords,
  heuristicEmphasis,
  llmEmphasis,
  loadTranscript,
  parseFix,
  transcribe,
  type FixReport,
} from './speech/index.js';
import { analyzeScene, AVOID_ALL, planCaptionPlacement, computeMattes, openMattes, type AvoidSet } from './vision/index.js';
import { DEFAULT_PRESET, PRESETS, type Preset } from './presets.js';
import { directEffects } from './render/fx-director.js';

export interface LlmConfig {
  provider: 'openai' | 'anthropic';
  model: string;
  apiKey: string;
  baseUrl?: string;
}

export interface CaptionJob {
  input: string;
  /** Preset name (see src/presets.ts). Default: per frame shape (DEFAULT_PRESET). */
  preset?: string;
  /** Video output. Omit for analysis-only runs (timeline / subtitles / preview). */
  output?: string;
  mode?: 'burn' | 'overlay';
  transcript?: string;
  model?: string;
  language?: string;
  /** Names and jargon to bias whisper ("Acme, SaaS, Lomé"); ignored with `transcript`. */
  vocab?: string;
  /** "wrong=right" phrase fixes applied to the transcript, word timing kept (see speech/edit.ts). */
  fixes?: string[];
  /** Overrides applied after the preset (CLI flags). */
  style?: Partial<StyleOptions>;
  /** What auto placement keeps clear of besides faces (always): text, objects, salient. Default all. */
  avoid?: AvoidSet;
  grouping?: Partial<GroupingOptions>;
  llm?: LlmConfig;
  fonts?: string[];
  timelineOut?: string;
  srtOut?: string;
  vttOut?: string;
  previewDir?: string;
  fromMs?: number;
  toMs?: number;
  crf?: number;
  log?: (stage: string, detail?: string) => void;
  progress?: (stage: string, pct: number) => void;
}

export interface CaptionResult {
  transcript: Transcript;
  groups: CaptionGroup[];
  scene: SceneAnalysis;
  timeline: Timeline;
  output?: string;
  previewHtml?: string;
}

/** Deep-ish merge for the style object (nested effect blocks merge key by key). */
/** Time each caption needs person mattes: from its first possibly-behind word's entrance (minus
 *  200 ms of lead) to the caption's end. Captions with no such word need none. */
export function behindSpans(timeline: Pick<Timeline, 'groups'> & Partial<Pick<Timeline, 'style'>>): Array<{ fromMs: number; toMs: number }> {
  return timeline.groups.flatMap((g) => {
    const style = timeline.style ? groupStyle(timeline.style, g) : undefined;
    const whole = style ? showsWholeGroup(style) : false;
    const behind = g.words.filter((w) => w.depth === 'behind' && (!style || !depthBlocked(style, w)) && (whole || wordAppearMs(w, g) < g.endMs));
    if (!behind.length) return [];
    const first = whole ? g.startMs : Math.min(...behind.map((w) => w.startMs));
    return [{ fromMs: Math.max(0, g.startMs - 200, first - 200), toMs: g.endMs }];
  });
}

function treatmentSummary(groups: CaptionGroup[]): string {
  const n: Record<string, number> = {};
  for (const g of groups) if (g.treatment && g.treatment !== 'plain') n[g.treatment] = (n[g.treatment] ?? 0) + 1;
  return Object.entries(n).map(([k, v]) => `${v} ${k}`).join(', ') || 'all plain';
}

export function mergeStyle(...layers: Array<Partial<StyleOptions> | undefined>): StyleOptions {
  return mergePartial(DEFAULT_STYLE, ...layers) as StyleOptions;
}

/** Deep-merges partial styles (textBg / stroke / shadow / typeScale per field), with no defaults. */
export function mergePartial(...layers: Array<Partial<StyleOptions> | undefined>): Partial<StyleOptions> {
  let out: Partial<StyleOptions> = {};
  for (const l of layers) {
    if (!l) continue;
    out = {
      ...out,
      ...l,
      ...(out.textBg || l.textBg ? { textBg: { ...out.textBg, ...l.textBg } as StyleOptions['textBg'] } : {}),
      ...(out.stroke || l.stroke ? { stroke: { ...out.stroke, ...l.stroke } as StyleOptions['stroke'] } : {}),
      ...(out.shadow || l.shadow ? { shadow: { ...out.shadow, ...l.shadow } as StyleOptions['shadow'] } : {}),
      ...(out.typeScale || l.typeScale ? { typeScale: { ...out.typeScale, ...l.typeScale } } : {}),
    };
  }
  return out;
}

/** Look up a preset, or pick the default for the frame shape. */
export function resolvePreset(name: string | undefined, portrait: boolean): { name: string; preset: Preset } {
  const key = name ?? (portrait ? DEFAULT_PRESET.portrait : DEFAULT_PRESET.landscape);
  const preset = PRESETS[key];
  if (!preset) throw new Error(`Unknown preset "${key}". Available: ${Object.keys(PRESETS).join(', ')}`);
  return { name: key, preset };
}

/** Clip groups to a [fromMs, toMs) window so trimmed renders only lay out what is shown. */
export function clipGroups(groups: CaptionGroup[], durationMs: number, fromMs?: number, toMs?: number): CaptionGroup[] {
  const lo = Math.max(0, fromMs ?? 0);
  const hi = Math.min(durationMs, toMs ?? durationMs);
  return groups
    .filter((g) => g.endMs > lo && g.startMs < hi)
    .map((g) => ({ ...g, startMs: Math.max(0, g.startMs), endMs: Math.min(g.endMs, durationMs) }));
}

export interface TranscriptJob {
  input: string;
  /** Existing transcript file to load instead of transcribing. */
  transcript?: string;
  model?: string;
  language?: string;
  vocab?: string;
  fixes?: string[];
  log?: (stage: string, detail?: string) => void;
  progress?: (stage: string, pct: number) => void;
}

/**
 * Transcribe a video (or load a transcript file), then apply the --fix list. Fixes run on every
 * call, never into the whisper cache, so re-running with new fixes is instant. A fix that matches
 * nothing is an error: in an agent's edit loop a silent no-op is the worst outcome.
 */
export async function getTranscript(job: TranscriptJob): Promise<{ transcript: Transcript; fixes: FixReport[] }> {
  const log = job.log ?? (() => {});
  const fixes = (job.fixes ?? []).map(parseFix);
  const vocab = job.vocab?.trim();
  if (vocab && job.transcript) log('vocab', 'ignored: the transcript comes from a file (--vocab only steers whisper)');
  if (vocab && vocab.length > 600) log('vocab', `${vocab.length} characters: whisper keeps only about the first 224 tokens`);
  const raw = job.transcript
    ? await loadTranscript(resolve(job.transcript))
    : await transcribe(resolve(job.input), {
        model: job.model,
        language: job.language,
        prompt: vocab || undefined,
        onProgress: (p) => job.progress?.('transcribe', p),
      });
  // A transcript written by `cinecap transcribe --fix` lists its fixes in meta.fixes: passing the
  // same fix again on caption is a no-op, not a "matched nothing" error.
  const done = new Set(Array.isArray(raw.meta?.fixes) ? (raw.meta.fixes as unknown[]).map(String) : []);
  const todo = fixes.filter((f) => !done.has(`${f.from}=${f.to}`));
  if (todo.length < fixes.length) log('fix', `${fixes.length - todo.length} already applied in the transcript file`);
  if (!todo.length) return { transcript: raw, fixes: [] };
  const { words, report } = applyFixes(raw.words, todo);
  const missed = report.filter((r) => r.matches === 0);
  if (missed.length) {
    throw new Error(
      `${missed.map((r) => `--fix "${r.fix.from}=${r.fix.to}"`).join(', ')} matched nothing. ` +
        'Copy the words as `cinecap transcribe` prints them (case and punctuation do not matter).',
    );
  }
  log('fix', report.map((r) => `${r.fix.from} → ${r.fix.to || '(removed)'} ×${r.matches}`).join('; '));
  const meta = { ...raw.meta, fixes: [...done, ...report.map((r) => `${r.fix.from}=${r.fix.to}`)] };
  return { transcript: { ...raw, words, meta }, fixes: report };
}

export async function captionVideo(job: CaptionJob): Promise<CaptionResult> {
  const log = job.log ?? (() => {});
  const progress = job.progress ?? (() => {});
  const input = resolve(job.input);
  const families = registerFonts(job.fonts);
  // Fail on bad fonts / presets before any slow work.
  if (job.preset) resolvePreset(job.preset, true);
  for (const fam of [job.style?.font1, job.style?.font2, job.preset && PRESETS[job.preset]?.style.font1, job.preset && PRESETS[job.preset]?.style.font2]) {
    if (fam && !families.includes(fam)) {
      throw new Error(`Font "${fam}" is not available. Installed: ${families.join(', ')}. Add one with --font-file.`);
    }
  }

  // Speech and vision are independent: run them side by side.
  log('analyse', 'speech + scene');
  // Bad --fix specs fail here, before any slow work; fixes that match nothing fail as soon as
  // the transcript is in.
  for (const f of job.fixes ?? []) parseFix(f);
  const transcriptP: Promise<Transcript> = getTranscript({ ...job, input, log, progress }).then((r) => r.transcript);
  const avoid = job.avoid ?? AVOID_ALL;
  // Detectors that are switched off are not run at all (they also key the scene cache).
  const sceneP = analyzeScene(input, {
    onProgress: (p) => progress('scene', p),
    detectText: avoid.text,
    detectObjects: avoid.objects,
    detectSaliency: avoid.salient,
  });
  const [transcript, scene] = await Promise.all([transcriptP, sceneP]);
  log('transcript', `${transcript.words.length} words, language ${transcript.language}`);
  log('scene', `${scene.faces.filter((f) => f.faces.length).length}/${scene.faces.length} samples with a face, accent ${scene.accentColor ?? 'none'}` +
    (scene.objects?.length ? `, objects ${[...new Set(scene.objects.map((o) => o.label))].join(', ')}` : ''));
  if (transcript.words.length === 0) throw new Error('No speech found in this video.');

  const portrait = scene.video.height > scene.video.width;
  const { name: presetName, preset } = resolvePreset(job.preset, portrait);
  const style = mergeStyle(preset.style, portrait ? preset.portrait : preset.landscape, job.style);
  // 9:16 video mostly ends up in a social app: keep clear of its buttons and description by default.
  if (!style.safeArea && portrait) style.safeArea = SOCIAL_SAFE_AREA;
  const grouping: GroupingOptions = { ...DEFAULT_GROUPING, ...preset.grouping, ...job.grouping };
  if (grouping.minWords > grouping.maxWords) {
    throw new Error(`--min-words (${grouping.minWords}) must be ≤ --max-words (${grouping.maxWords})`);
  }
  log('style', `${presetName} (${portrait ? 'portrait' : 'landscape'}), ${style.font1}${style.font2 ? ` + ${style.font2}` : ''}, ${style.animation}`);

  const emphasis: EmphasisProvider = job.llm ? llmEmphasis(job.llm) : heuristicEmphasis;
  // Keep speech phrases intact across cuts. The visual placement stage splits their layouts,
  // while the subtitles and transcript keep a single, uninterrupted cue.
  const words = transcript.words.filter((w) => w.startMs < scene.video.durationMs && w.endMs > 0)
    .map((w) => ({ ...w, startMs: Math.max(0, w.startMs), endMs: Math.min(w.endMs, scene.video.durationMs) }));
  const grouped = clipGroups(groupWords(words, { ...grouping, language: transcript.language }), scene.video.durationMs, job.fromMs, job.toMs);
  const emphasised = await emphasis.assign(grouped, transcript.language, { maxKeyWords: grouping.maxKeyWords });
  // Director: a treatment per caption from its content (number, punchline, question, aside),
  // turned into per-caption style overrides by the preset. The user's own flags still win.
  const directed = style.director === 'on' && preset.treatments;
  const groups = directed
    ? direct(emphasised, transcript.language, { seed: style.seed ?? 0, cutsMs: scene.cuts })
    : emphasised;
  const groupStyles = groups.map((g) => {
    const t = directed && g.treatment ? preset.treatments![g.treatment] : undefined;
    return t ? mergePartial(t, job.style) : undefined;
  });
  log('groups', `${groups.length} captions (emphasis: ${emphasis.name}${directed ? `, director: ${treatmentSummary(groups)}` : ''})`);

  const placements = planCaptionPlacement(groups, scene, style.position, {
    safeArea: style.safeArea,
    // An explicitly set safe area is a hard user constraint. The portrait default can use the
    // lower chest when a strict social region would make the captions unreadable.
    bodyFallback: portrait && job.style?.safeArea === undefined,
    avoid,
  });
  const visualGroups = placements.map((p) => p.group);
  const regions = placements.map((p) => p.region);
  const layoutOpts = {
    language: transcript.language,
    groupStyles: placements.map((p) => groupStyles[p.sourceIndex]),
    protectedFaces: placements.map((p) => p.faces),
    bodyRegions: placements.map((p) => p.bodyRegion),
    adaptiveScale: style.position === 'auto' && job.style?.scale === undefined,
    selectiveDepth: true,
  };
  let timeline = layoutGroups(visualGroups, regions, scene, style, layoutOpts);
  const obstacles = {
    ...(avoid.objects && scene.objects ? { objects: scene.objects } : {}),
    ...(avoid.text && scene.textRegions ? { text: scene.textRegions } : {}),
  };
  const withObstacles = (t: Timeline): Timeline => (Object.keys(obstacles).length ? { ...t, obstacles } : t);
  timeline = withObstacles(timeline);

  // Depth (text behind the speaker): person mattes only while a word that may go behind is on
  // screen (from the first such word's entrance to the caption's end; a tucked word stays until the
  // caption leaves), then lay out again against the real silhouette. Mattes are cached per frame,
  // so widening the spans later only computes the frames that are missing.
  let mattes: MatteSource | undefined;
  const depthSpans = behindSpans(timeline);
  if (depthSpans.length && (job.output || job.previewDir)) {
    const secs = depthSpans.reduce((a, s) => a + (s.toMs - s.fromMs), 0) / 1000;
    log('depth', `person mattes for ${depthSpans.length} captions (${secs.toFixed(1)} s)`);
    const depthGroupIds = new Set(timeline.groups.filter((g) => g.words.some((w) => w.depth === 'behind')).map((g) => g.id));
    let ref = await computeMattes(input, depthSpans, { onProgress: (p) => progress('depth', p) });
    mattes = openMattes(ref);
    timeline = withObstacles(layoutGroups(visualGroups, regions, scene, style, { ...layoutOpts, mattes, depthGroupIds }));
    // The silhouette can move the tuck to a word that enters earlier: cover it too, so a word is
    // never drawn in front and then cut once its matte starts.
    const missing = behindSpans(timeline).filter((s) => !depthSpans.some((d) => d.fromMs <= s.fromMs && d.toMs >= s.toMs));
    if (missing.length) {
      mattes.close();
      ref = await computeMattes(input, [...depthSpans, ...missing], { onProgress: (p) => progress('depth', p) });
      mattes = openMattes(ref);
    }
    timeline.mattes = ref;
  }

  // The effect director picks which key words get which effect, now that the layout is final.
  if (timeline.style.fxAuto) {
    directEffects(timeline);
    const n = (fx: string) => timeline.groups.flatMap((g) => g.words).filter((w) => w.fx?.includes(fx as never)).length;
    log('effects', `${n('invert')} invert, ${n('bar')} bar, ${n('glitch')} glitch (mixed by meaning)`);
  }
  const bodyCount = timeline.groups.filter((g) => g.placement === 'body').length;
  if (bodyCount) log('placement', `${bodyCount} portrait slices use the lower chest band (18% bottom margin retained)`);
  const omitted = timeline.groups.filter((g) => !g.words.length).length;
  if (omitted) log('placement', `${omitted} visual slices have no face-clear space; their words are kept in the subtitles`);

  const writes: Promise<unknown>[] = [];
  const out = async (path: string | undefined, data: string) => {
    if (!path) return;
    await mkdir(dirname(resolve(path)), { recursive: true });
    await writeFile(resolve(path), data);
  };
  writes.push(out(job.timelineOut, JSON.stringify(timeline, null, 2)));
  writes.push(out(job.srtOut, toSrt(groups)));
  writes.push(out(job.vttOut, toVtt(groups)));
  await Promise.all(writes);

  const result: CaptionResult = { transcript, groups, scene, timeline };

  if (job.previewDir) {
    // Copy the video in so the preview folder is portable (can be zipped, served or shared).
    result.previewHtml = await writePreview(timeline, resolve(job.previewDir), {
      copyVideo: true,
      title: `cinecap · ${parse(input).base}`,
    });
    log('preview', result.previewHtml);
  }

  if (job.output) {
    const output = resolve(job.output);
    await mkdir(dirname(output), { recursive: true });
    log('render', output);
    await renderVideo(timeline, {
      output,
      mode: job.mode ?? 'burn',
      crf: job.crf,
      fromMs: job.fromMs,
      toMs: job.toMs,
      mattes,
      onProgress: (p) => progress('render', p),
    });
    result.output = output;
  }
  mattes?.close();
  return result;
}

/** Re-render a saved (possibly hand-edited) timeline JSON. */
export async function renderTimelineFile(
  timelinePath: string,
  opts: { output: string; sound?: Pick<StyleOptions, 'sfx' | 'sfxDb' | 'soundTake'>; mode?: 'burn' | 'overlay'; fonts?: string[]; crf?: number; progress?: (pct: number) => void },
): Promise<void> {
  registerFonts(opts.fonts);
  const timeline = JSON.parse(await readFile(resolve(timelinePath), 'utf8')) as Timeline;
  if (timeline.version !== 1) throw new Error(`Unsupported timeline version ${String(timeline.version)}`);
  if (opts.sound && Object.keys(opts.sound).length) {
    Object.assign(timeline.style, opts.sound);
    if (!timeline.style.sfx) timeline.style.sfx = true;
  }
  await renderVideo(timeline, { output: resolve(opts.output), mode: opts.mode ?? 'burn', crf: opts.crf, onProgress: opts.progress });
}

/** "talk.mp4" → "talk.captioned.mp4" (overlay mode → ".mov"). */
export function defaultOutput(input: string, mode: 'burn' | 'overlay'): string {
  const p = parse(resolve(input));
  return join(p.dir, mode === 'overlay' ? `${p.name}.captions.mov` : `${p.name}.captioned.mp4`);
}
