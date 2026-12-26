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
import { fitCaption } from './render/readable.js';
import { foregroundSpans, foregroundTimeline } from './render/foreground.js';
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
import { activeObstacles, clearRegion } from './vision/graphics.js';
import { safeRect } from './vision/regions.js';
import { DEFAULT_PRESET, PRESETS, type Preset } from './presets.js';
import { directEffects } from './render/fx-director.js';
import { wordInk } from './render/ink.js';
import { sampleBackdrop } from './render/backdrop.js';
import { adaptInk, blockInk, panelInk, composeVisual, roomyRegion, editorialRegion, interviewLight, planVisual, readingSize } from './visual/director.js';
import { selectDirection } from './visual/direction.js';
import { scoreRhythm } from './visual/rhythm.js';
import { readStory } from './visual/story.js';

/** In a mix, line looks are set this much larger, to hold their own beside the block looks. */
export const MIX_LINE_SCALE = 1.18;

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
  visualDirector?: boolean;
  /** Optional matching score plan path, auto (local model if installed), or off (rules). */
  visualStory?: string;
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
  /** Override the scene analyzer's face sample interval for long recordings. */
  faceEveryMs?: number;
  grouping?: Partial<GroupingOptions>;
  llm?: LlmConfig;
  fonts?: string[];
  timelineOut?: string;
  srtOut?: string;
  vttOut?: string;
  previewDir?: string;
  fromMs?: number;
  toMs?: number;
  /**
   * Several looks in one video: each span of time is captioned in its own preset (grouping,
   * style, treatments, block rhythm), all in one timeline. Spans are in order and do not overlap;
   * `preset` is then ignored. See src/mix.ts for the director that plans them.
   */
  mix?: Array<{ fromMs: number; toMs: number; preset: string }>;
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

export function behindSpans(timeline: Pick<Timeline, 'groups'>) {
  return foregroundSpans(timeline.groups);
}

/** Coalesce a flash at a look boundary before timing the visual and sound
 * passes. Adjacent looks may both lead the same cluster of fast words. */
export function mergeFlashPages(pages: CaptionGroup[], looks: Preset[]) {
  for (let i = pages.length - 2; i >= 0; i--) {
    const a = pages[i]!, b = pages[i + 1]!;
    if (a.endMs - a.startMs >= 140 || b.startMs - a.endMs > 180 || a.words.length + b.words.length > 8) continue;
    pages.splice(i, 2, { ...b, startMs: a.startMs, words: [...a.words, ...b.words] });
    looks.splice(i, 1);
  }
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
  if (!job.transcript && typeof raw.meta?.recoveredWords === 'number') log('speech', `${raw.meta.recoveredWords} words recovered from speech the first pass skipped`);
  if (!job.transcript && raw.meta?.verificationFailed) log('speech', 'Turbo verification failed, using the primary transcript');
  if (!job.transcript && Array.isArray(raw.meta?.changes)) {
    log('speech', raw.meta.changes.length + ' phrase corrections using ' + raw.meta.verifier);
  }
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
  const visual = !!job.visualDirector || job.visualStory !== undefined;
  if (visual && job.style?.director === 'off') throw new Error('Visual direction conflicts with --no-director.');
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
    faceEveryMs: job.faceEveryMs,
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
  const mix = job.mix?.length ? job.mix : undefined;
  const { name: presetName, preset } = resolvePreset(mix ? mix[0]!.preset : job.preset, portrait);
  // In a mix no look is the base: every caption carries its own look's whole style.
  const style = mix ? mergeStyle(job.style) : mergeStyle(preset.style, portrait ? preset.portrait : preset.landscape,
    visual && !job.preset ? { colorOverride: null, depth: 'always', fxAuto: false } : undefined, job.style);
  style.depth = 'always';
  // 9:16 video mostly ends up in a social app: keep clear of its buttons and description by default.
  if (!style.safeArea && portrait) style.safeArea = SOCIAL_SAFE_AREA;
  const grouping: GroupingOptions = { ...DEFAULT_GROUPING, ...preset.grouping, ...job.grouping };
  if (grouping.minWords > grouping.maxWords) {
    throw new Error(`--min-words (${grouping.minWords}) must be ≤ --max-words (${grouping.maxWords})`);
  }
  if (mix) log('style', `mix of ${new Set(mix.map((m) => m.preset)).size} looks in ${mix.length} spans (${portrait ? 'portrait' : 'landscape'})`);
  else log('style', `${presetName} (${portrait ? 'portrait' : 'landscape'}), ${style.font1}${style.font2 ? ` + ${style.font2}` : ''}, ${style.animation}`);

  const emphasis: EmphasisProvider = job.llm ? llmEmphasis(job.llm) : heuristicEmphasis;
  // Keep speech phrases intact across cuts. The visual placement stage splits their layouts,
  // while the subtitles and transcript keep a single, uninterrupted cue.
  const words = transcript.words.filter((w) => w.startMs < scene.video.durationMs && w.endMs > 0)
    .map((w) => ({ ...w, startMs: Math.max(0, w.startMs), endMs: Math.min(w.endMs, scene.video.durationMs) }));
  // In a mix each span is grouped by its own look (a block look wants longer phrases than a line
  // look), and a caption gives way to the next one even when that belongs to another look.
  const lookOf: Preset[] = [];
  let grouped: CaptionGroup[];
  if (mix) {
    grouped = [];
    for (const m of mix) {
      const p = resolvePreset(m.preset, portrait).preset;
      const span = words.filter((w) => w.startMs >= m.fromMs && w.startMs < m.toMs);
      if (span.length === 0) continue;
      // A look whose turn is one composition keeps the span whole; the others page it their own way.
      const whole = p.turn?.whole && span.length <= (p.turn.maxWords ?? 8);
      const pages = whole
        ? groupWords(span, { ...DEFAULT_GROUPING, ...p.grouping, ...job.grouping, minWords: span.length, maxWords: span.length, maxChars: 999,
          maxGroupMs: 60000, breakOnPauseMs: 60000, language: transcript.language })
        : groupWords(span, { ...DEFAULT_GROUPING, ...p.grouping, ...job.grouping, language: transcript.language,
          danglingScale: p.style.lockup ? 2.5 : undefined });
      for (const g of pages) {
        grouped.push({ ...g, id: grouped.length });
        lookOf.push(p);
      }
    }
    for (let i = 0; i + 1 < grouped.length; i++) {
      if (grouped[i]!.endMs > grouped[i + 1]!.startMs) grouped[i] = { ...grouped[i]!, endMs: grouped[i + 1]!.startMs };
    }
    grouped = grouped.map((g) => ({ ...g, startMs: Math.max(0, g.startMs), endMs: Math.min(g.endMs, scene.video.durationMs) }));
    if (style.position === 'auto') mergeFlashPages(grouped, lookOf);
  } else {
    grouped = clipGroups(groupWords(words, { ...grouping, language: transcript.language, minTailMs: visual ? 240 : undefined,
      danglingScale: style.lockup && style.lockup !== 'none' ? 2.5 : undefined }), scene.video.durationMs, job.fromMs, job.toMs);
  }
  let emphasised = await emphasis.assign(grouped, transcript.language, { maxKeyWords: mix ? undefined : grouping.maxKeyWords });
  if (mix) {
    // each look's own limit on key words: the last one marked is the one the phrase lands on
    emphasised = emphasised.map((g, i) => {
      const cap = lookOf[i]?.grouping?.maxKeyWords;
      const keys = g.words.map((w, k) => (w.tier === 'key' ? k : -1)).filter((k) => k >= 0);
      if (cap === undefined || keys.length <= cap) return g;
      const keep = new Set(keys.slice(-cap));
      return { ...g, words: g.words.map((w, k) => (w.tier === 'key' && !keep.has(k) ? { ...w, tier: 'normal' as const } : w)) };
    });
  }
  // Director: a treatment per caption from its content (number, punchline, question, aside),
  // turned into per-caption style overrides by the preset. The user's own flags still win.
  const directed = style.director === 'on' && preset.treatments;
  const groups = directed || visual || mix
    ? direct(emphasised, transcript.language, { seed: style.seed ?? 0, cutsMs: scene.cuts })
    : emphasised;
  // Lockup looks: which captions are composed as a block and which rest as a plain line.
  const composed = !!style.lockup && style.lockup !== 'none';
  const rhythm = composed && preset.rest
    ? scoreRhythm(groups, transcript.language, { density: style.lockupDensity ?? 0.55 }, { seed: style.seed ?? 0, cutsMs: scene.cuts })
    : undefined;
  const groupStyles = groups.map((g, i) => {
    if (mix) {
      // The caption's whole look, then what its content calls for inside that look.
      const p = lookOf[i]!;
      const whole = mergePartial(p.style, portrait ? p.portrait : p.landscape);
      // At the pace of a mix a block look is there for its block: compose every caption that can carry one.
      const carries = g.words.some((w) => w.tier !== 'minor') && g.endMs - g.startMs >= 450;
      if (p.style.lockup && p.rest && !carries) return mergePartial(whole, p.rest, job.style, { lockup: 'none' });
      const t = p.style.director === 'on' && g.treatment ? p.treatments?.[g.treatment] : undefined;
      // Beside composed blocks a line look set at its usual size reads as small: in a mix it is set larger.
      const larger = p.style.lockup ? undefined : { scale: (p.style.scale ?? 1) * MIX_LINE_SCALE };
      return mergePartial(whole, t, larger, job.style);
    }
    if (rhythm?.[i]!.weight === 'rest') return mergePartial(preset.rest, job.style, { lockup: 'none' });
    const t = directed && g.treatment ? preset.treatments![g.treatment] : undefined;
    return t ? mergePartial(t, job.style) : undefined;
  });
  log('groups', `${groups.length} captions (emphasis: ${emphasis.name}${directed ? `, director: ${treatmentSummary(groups)}` : ''})`);
  if (rhythm) log('rhythm', `${rhythm.filter((r) => r.weight === 'block').length} composed, ${rhythm.filter((r) => r.weight === 'rest').length} plain`);

  const story = visual ? await readStory(job.visualStory ?? 'auto', input, scene.video.durationMs, words, log) : [];
  const plan = visual ? planVisual(groups, transcript.language, story) : undefined;
  const direction = plan && !job.preset ? selectDirection(groups, story, scene, transcript.language) : undefined;
  if (direction) log('visual', direction.look + ' at ' + direction.wordsPerSecond.toFixed(1) + ' words/s');
  if (plan) log('visual', story.length ? `${story.length} story passages` : 'transcript and shot cues');
  const placements = planCaptionPlacement(plan?.map(p => p.group) ?? groups, scene, style.position, {
    safeArea: style.safeArea,
    // An explicitly set safe area is a hard user constraint. The portrait default can use the
    // lower chest when a strict social region would make the captions unreadable.
    compactFallback: visual && !!job.style?.safeArea,
    bodyFallback: portrait && job.style?.safeArea === undefined,
    avoid,
  });
  const obstacles = {
    ...(avoid.objects && scene.objects ? { objects: scene.objects } : {}),
    ...(avoid.text && scene.dividers ? { dividers: scene.dividers } : {}),
    ...(avoid.text && scene.textRegions ? { text: scene.textRegions } : {}),
  };
  // A clean panel within a diagram or card takes precedence over widening a
  // region for a display look. It must stay clear for the entire visible slice.
  const safe = safeRect(portrait, style.safeArea);
  const bounds = { x: safe.l, y: safe.t, w: safe.r - safe.l, h: safe.b - safe.t };
  const panels = placements.map(({ group, faces }) => {
    if (!avoid.text || style.position !== 'auto' || !scene.graphics?.length) return;
    const samples = scene.graphics.filter(s => s.fromMs < group.endMs && s.toMs > group.startMs);
    if (!samples.length) return;
    const region = clearRegion(bounds, [...faces, ...activeObstacles(obstacles, group)], samples);
    if (!region) return;
    const dx = Math.min(.016, region.w * .05), dy = Math.min(.016, region.h * .07);
    return { region: { ...region, x: region.x + dx, y: region.y + dy, w: region.w - 2 * dx, h: region.h - 2 * dy },
      light: samples[0]!.light };
  });
  const visualGroups = placements.map((p) => p.group);
  const editorial = visual && !job.preset && style.position === 'auto';
  // Block looks and mixes take more room: the region reaches toward the speaker (big words may
  // pass behind), never closer to a face than a small gap.
  const roomy = (composed || !!mix) && style.position === 'auto';
  const regions = placements.map((p, i) => panels[i]?.region ?? (editorial ? editorialRegion(p.region, scene)
    : roomy ? roomyRegion(p.region, p.faces) : p.region));
  const choices = plan && placements.map((p, i) => composeVisual(plan[p.sourceIndex]!, regions[i]!, scene, !!job.preset, direction));
  const layoutOpts = {
    language: transcript.language,
    groupStyles: choices ? choices.map(c => mergePartial(c.style, job.style)) :
      placements.map((p) => groupStyles[p.sourceIndex]),
    // Manual regions do not carry detector boxes. Keep the safety check even if
    // the creator has pinned the text to a particular part of the frame.
    protectedFaces: placements.map(p => visual && style.position !== 'auto'
      ? scene.faces.filter(f => f.tMs >= p.group.startMs - 100 && f.tMs < p.group.endMs + 100).flatMap(f => f.faces)
      : p.faces),
    bodyRegions: placements.map((p, i) => panels[i] ? undefined : p.bodyRegion),
    adaptiveScale: style.position === 'auto' && job.style?.scale === undefined,
    selectiveDepth: true,
  };
  let timeline = layoutGroups(visualGroups, regions, scene, style, layoutOpts);
  if (roomy) {
    // More room must mean bigger type. Near a face the wider region can trip the face guard and
    // come out smaller, or empty: those captions keep the region they had.
    const narrow = layoutGroups(visualGroups, placements.map((p) => p.region), scene, style, layoutOpts);
    const biggest = (g: Timeline['groups'][number]) => g.words.reduce((m, w) => Math.max(m, w.fontSizePx), 0);
    let kept = 0;
    timeline.groups.forEach((g, i) => {
      if (!panels[i] && biggest(g) < biggest(narrow.groups[i]!) * 1.02) {
        regions[i] = placements[i]!.region;
        kept++;
      }
    });
    if (kept) timeline = layoutGroups(visualGroups, regions, scene, style, layoutOpts);
    log('room', `${timeline.groups.length - kept} of ${timeline.groups.length} captions reach toward the speaker for more room`);
  }
  // Reconsider the hierarchy using the actual chest band selected by layout. Keep
  // both passes behind the same face and safe-area checks and compare measured type.
  if (choices && plan) {
    const floor = Math.min(scene.video.width, scene.video.height) * 0.047;
    const trials = timeline.groups.map((g, i) => {
      const current = choices[i]!;
      if (g.placement === 'body' && current.decision.fit === 'tight') {
        const body = composeVisual(plan[placements[i]!.sourceIndex]!, g.region, scene, !!job.preset, direction);
        if (body.decision.fit !== 'tight') return body;
      }
      if (readingSize(g) >= floor) return undefined;
      const strip = panels[i] ? undefined : placements[i]!.compactRegion;
      const shallow = strip && strip.h * scene.video.height < 1.3 * floor;
      const keySize = current.style.editorial && current.style.font2 ? (shallow ? 1.16 : 1.4) : 1.12;
      return { decision: { ...current.decision, fit: 'simplified' as const }, style: mergePartial(current.style, {
        keyOwnLine: false, keyUppercase: false, keyDecoration: 'none',
        animation: current.style.editorial ? current.style.animation : 'fade',
        typeScale: { key: { size: keySize, weight: current.style.editorial ? 550 : 750 } }, depth: 'always',
      }) };
    });
    if (trials.some(Boolean)) {
      const groupStyles = trials.map((c, i) => c ? mergePartial(c.style, job.style) : layoutOpts.groupStyles[i]);
      const trialRegions = regions.map((r, i) =>
        !panels[i] && trials[i]?.decision.fit === 'simplified' ? placements[i]!.compactRegion ?? r : r);
      const trial = layoutGroups(visualGroups, trialRegions, scene, style, { ...layoutOpts, groupStyles });
      let changed = false;
      trials.forEach((c, i) => {
        if (!c) return;
        const before = readingSize(timeline.groups[i]!);
        const after = readingSize(trial.groups[i]!);
        const usable = c.decision.fit === 'simplified' ? after > before : after >= Math.min(floor, before) && after > 0;
        if (usable) {
          layoutOpts.groupStyles[i] = groupStyles[i];
          choices[i] = c;
          regions[i] = trialRegions[i]!;
          changed = true;
        }
      });
      if (changed) timeline = layoutGroups(visualGroups, regions, scene, style, layoutOpts);
    }
  }
  const withObstacles = (t: Timeline): Timeline => (Object.keys(obstacles).length ? { ...t, obstacles } : t);
  timeline = withObstacles(timeline);

  // Every visible word, including a transition or a rest between two looks,
  // needs the subject in front. Layout hints only decide the initial placement.
  timeline = foregroundTimeline(timeline);
  let mattes: MatteSource | undefined;
  // A failed initial layout can still recover at final fit. Reserve its matte too.
  const depthSpans = foregroundSpans(visualGroups);
  if (depthSpans.length && (job.output || job.previewDir)) {
    log('depth', `protecting the speaker across ${depthSpans.length} captions`);
    const ref = await computeMattes(input, depthSpans, { onProgress: (p) => progress('depth', p) });
    mattes = openMattes(ref);
    timeline.mattes = ref;
  }

  timeline.groups = timeline.groups.map((g, i) => {
    const panel = panels[i];
    if (panel) g = { ...g, surface: panel.light ? 'light' : 'dark', region: panel.region };
    return fitCaption(g, visualGroups[i]!, timeline, mattes, layoutOpts.protectedFaces[i]!);
  });

  if (direction) timeline.direction = direction;
  if (choices) timeline.groups.forEach((g, i) => { g.visual = choices[i]!.decision; });

  // Sample only once after all placement and reflow. Built-in palettes are
  // starting points. Explicit colour and backdrop choices take precedence.
  const autoInk = !job.style?.colorOverride && !job.style?.textBg?.enabled;
  const backdrop = autoInk ? await sampleBackdrop('ffmpeg', input, timeline, { ink: true, fps: 6 }) : undefined;
  if (backdrop && !job.style?.stroke && !job.style?.shadow) {
    if (choices && !job.preset && !style.colorOverride && !job.style?.accentOverride) {
      const side = editorial && interviewLight(timeline, backdrop);
      if (side) timeline.sideLight = side;
      else timeline.groups = timeline.groups.map(g => adaptInk(g, backdrop));
    }
    if ((composed || mix) && !job.style?.accentOverride) {
      timeline.groups = timeline.groups.map(g => composed || g.style?.lockup ? blockInk(g, backdrop) : g);
    }
  }
  if (panels.some(Boolean)) {
    timeline.groups = timeline.groups.map(g => panelInk(g, style, job.style));
    log('placement', `${panels.filter(Boolean).length} captions use open space on graphics`);
  }
  if (backdrop && !timeline.sideLight) {
    const before = timeline.groups;
    timeline.groups = before.map(g => wordInk(g, backdrop, style, job.style));
    const changed = timeline.groups.filter((g, i) => g !== before[i]).length;
    if (changed) log('ink', `${changed} captions adjusted for local word contrast`);
  }
  // The effect director picks which key words get which effect, now that the layout is final.
  // Key-word effects assume a word on a line of text; a composed block has its own emphasis.
  if (timeline.style.fxAuto && (!timeline.style.lockup || timeline.style.lockup === 'none')) {
    directEffects(timeline);
    const n = (fx: string) => timeline.groups.flatMap((g) => g.words).filter((w) => w.fx?.includes(fx as never)).length;
    log('effects', `${n('invert')} invert, ${n('bar')} bar, ${n('glitch')} glitch (mixed by meaning)`);
  }
  const bodyCount = timeline.groups.filter((g) => g.placement === 'body').length;
  if (bodyCount) log('placement', `${bodyCount} portrait slices use the lower chest band (18% bottom margin retained)`);
  const omitted = timeline.groups.filter((g) => !g.words.length).length;
  if (omitted) log('placement', `${omitted} visual slices have no clear space; their words are kept in the subtitles`);

  // The sound mix places the voice by what the words' times are counted from.
  if (transcript.clock) timeline.clock = transcript.clock;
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
  opts: { output: string; sound?: Pick<StyleOptions, 'sfx' | 'sfxDb' | 'sfxDensity' | 'sfxPalette' | 'soundTake'>; mode?: 'burn' | 'overlay'; fonts?: string[]; crf?: number; progress?: (pct: number) => void },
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
