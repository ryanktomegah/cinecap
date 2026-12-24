#!/usr/bin/env node
import { Command, InvalidArgumentError, Option } from 'commander';
import { existsSync } from 'node:fs';
import { SOCIAL_SAFE_AREA, type CaptionGroup, type PositionPreset, type SafeArea, type StyleOptions, type Timeline } from '../core/types.js';
import { registerFonts } from '../layout/index.js';
import { auditionSound } from '../render/encode.js';
import { personalSfxDir, useSfxDir } from '../render/sfx.js';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, parse, resolve } from 'node:path';
import { captionVideo, defaultOutput, getTranscript, renderTimelineFile, type LlmConfig } from '../pipeline.js';
import { formatTranscriptJson, parseFix, transcriptText } from '../speech/index.js';
import { parseAvoid } from '../vision/index.js';
import { PRESETS } from '../presets.js';
import { looksReel, looksSheet } from '../looks.js';
import { mixVideo } from '../mix.js';
import { aeCaptions, aeFonts, afterEffectsScript } from '../export/aftereffects.js';
import { fcpxml } from '../export/fcpxml.js';
import { toSrt } from '../core/export.js';
import { ANIMATION_STYLES } from '../render/animate.js';

const POSITIONS: PositionPreset[] = [
  'auto', 'top-left', 'top', 'top-right', 'left', 'center', 'right', 'bottom-left', 'bottom', 'bottom-right',
];

const num = (min: number, max: number) => (v: string) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new InvalidArgumentError(`expected a number from ${min} to ${max}`);
  return n;
};
const soundTake = (v: string) => {
  const n = num(0, 1e9)(v);
  if (!Number.isInteger(n)) throw new InvalidArgumentError('expected an integer take number');
  return n;
};
function soundOptions(o: { sfx?: boolean | string; sfxDb?: number; sfxDensity?: number; sfxPalette?: 'cinematic' | 'tactile'; soundTake?: number }): Partial<StyleOptions> {
  return {
    ...(o.sfx ? { sfx: typeof o.sfx === 'string' ? resolve(o.sfx) : true } : {}),
    ...(o.sfxPalette ? { sfxPalette: o.sfxPalette } : {}),
    ...(o.sfxDensity != null ? { sfxDensity: o.sfxDensity } : {}),
    ...(o.sfxDb != null ? { sfxDb: o.sfxDb } : {}),
    ...(o.soundTake != null ? { soundTake: o.soundTake } : {}),
  };
}
const hex = (v: string) => {
  if (!/^#?[0-9a-f]{6}$/i.test(v)) throw new InvalidArgumentError('expected a hex colour like #F5C542');
  return v.startsWith('#') ? v : `#${v}`;
};
/** --accent: a hex colour or a common name. */
const ACCENT_NAMES: Record<string, string> = {
  yellow: '#FFD43B', white: '#FFFFFF', orange: '#FF9F1C', red: '#FF4D4D', pink: '#FF7AC6',
  green: '#4ADE80', blue: '#60A5FA', cyan: '#67E5FD', purple: '#B794F6',
};
function fxList(v: string): Array<'invert' | 'bar' | 'glitch'> | 'auto' | 'none' {
  const all = ['invert', 'bar', 'glitch'] as const;
  const list = v.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
  if (list.length === 1 && (list[0] === 'auto' || list[0] === 'none')) return list[0];
  if (list.length === 1 && list[0] === 'all') return [...all];
  for (const x of list) {
    if (!(all as readonly string[]).includes(x)) throw new InvalidArgumentError(`unknown effect "${x}" (use ${all.join(', ')} or all)`);
  }
  return list as Array<'invert' | 'bar' | 'glitch'>;
}
const accentColour = (v: string) => ACCENT_NAMES[v.trim().toLowerCase()] ?? hex(v.trim());
const collect = (v: string, prev: string[]) => [...prev, v];
/** --fix: checked as it is read so a typo fails before any slow work. */
const collectFix = (v: string, prev: string[]) => {
  try {
    parseFix(v);
  } catch (e) {
    throw new InvalidArgumentError(e instanceof Error ? e.message : String(e));
  }
  return [...prev, v];
};
const VOCAB_HELP = 'names and jargon to help whisper spell them, e.g. "Acme, SaaS, Lomé" (re-transcribes once, then cached)';
const FIX_HELP =
  'replace words, keeping their timing: "wrong=right" (repeatable); case and punctuation do not matter, ' +
  'the word count may change, "wrong=" deletes; a fix that matches nothing is an error';

function parseSafeArea(v: string): SafeArea {
  if (v === 'social') return SOCIAL_SAFE_AREA;
  if (v === 'none') return { top: 0, right: 0, bottom: 0, left: 0 };
  const n = v.split(',').map(Number);
  if (n.length !== 4 || n.some((x) => !(x >= 0 && x < 0.5))) {
    throw new Error('--safe-area must be social, none, or four fractions top,right,bottom,left (each 0–0.5)');
  }
  return { top: n[0]!, right: n[1]!, bottom: n[2]!, left: n[3]! };
}

/** "anthropic:claude-haiku-5-5" or "openai:gpt-4.1-mini" → LlmConfig (key from the environment, never a flag). */
function parseLlm(spec: string): LlmConfig {
  const [provider, ...rest] = spec.split(':');
  const model = rest.join(':');
  if ((provider !== 'anthropic' && provider !== 'openai') || !model) {
    throw new InvalidArgumentError('expected anthropic:<model> or openai:<model>');
  }
  const apiKey = provider === 'anthropic' ? process.env.ANTHROPIC_API_KEY : process.env.OPENAI_API_KEY;
  const baseUrl = provider === 'openai' ? process.env.OPENAI_BASE_URL : process.env.ANTHROPIC_BASE_URL;
  if (!apiKey && !(provider === 'openai' && baseUrl)) {
    throw new InvalidArgumentError(`set ${provider === 'anthropic' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'} (or OPENAI_BASE_URL for a local server)`);
  }
  return { provider, model, apiKey: apiKey ?? 'local', baseUrl };
}

/** A single-line progress bar on stderr that never spams logs when stderr is not a TTY. */
function makeProgress(quiet: boolean) {
  let last = '';
  const tty = process.stderr.isTTY;
  return {
    log(stage: string, detail?: string) {
      if (quiet) return;
      if (tty && last) process.stderr.write('\r\x1b[2K');
      last = '';
      process.stderr.write(`• ${stage}${detail ? `  ${detail}` : ''}\n`);
    },
    progress(stage: string, pct: number) {
      if (quiet || !tty) return;
      const p = Math.max(0, Math.min(100, Math.round(pct * (pct <= 1 ? 100 : 1))));
      const width = 24;
      const filled = Math.round((p / 100) * width);
      last = `  ${stage.padEnd(10)} ${'█'.repeat(filled)}${'░'.repeat(width - filled)} ${String(p).padStart(3)}%`;
      process.stderr.write(`\r\x1b[2K${last}`);
    },
    done() {
      if (tty && last) process.stderr.write('\r\x1b[2K');
    },
  };
}

const program = new Command();
program
  .name('cinecap')
  .description('Cinematic captions for talking-head video: word-timed, emphasis-aware, placed around the face.')
  .version('0.3.0');
// One machine, one set of sounds: a plain --sfx plays the user's own folder when they keep one.
program.hook('preAction', (_program, command) => {
  useSfxDir(() => personalSfxDir(), command.opts().quiet ? undefined : (text) => process.stderr.write(`• sounds  ${text}\n`));
});

program
  .command('caption', { isDefault: true })
  .description('caption a video (default command)')
  .argument('<input>', 'video file')
  .option('-o, --output <file>', 'output video (default: <input>.captioned.mp4, or .captions.mov with --overlay)')
  .option('--overlay', 'write a transparent captions-only overlay (.mov ProRes 4444 or .webm) instead of burning in')
  .option('--no-video', 'skip rendering video (use with --timeline / --srt / --vtt / --preview)')
  .addOption(new Option('-p, --preset <name>', 'look preset (default: stack for tall video, headline for wide)').choices(Object.keys(PRESETS)))
  .addOption(new Option('-a, --animation <style>', 'word animation').choices(ANIMATION_STYLES))
  .addOption(new Option('--position <where>', 'caption placement').choices(POSITIONS))
  .option('--font1 <family>', 'font for most words')
  .option('--font2 <family>', 'font for key words')
  .option('--font-file <path>', 'register an extra .ttf/.otf file or folder (repeatable)', collect, [] as string[])
  .option('--color <hex>', 'one colour for every word (turns off scene colours)', hex)
  .option('--fx <list>', 'key-word effects. auto (default outside visual direction): an editor mixes invert, bar and glitch by meaning (punchline, number, question), each rare. none: no effects. Or a comma list (invert, bar, glitch, all) put on every key word', fxList)
  .option('--sfx [folder]', 'sound effects from this folder; with none, your own sounds in ~/.config/cinecap/sfx if any, else the built-in ones')
  .option('--sound-take <n>', 'select a repeatable alternate sound arrangement without changing captions', soundTake)
  .option('--sfx-palette <name>', 'tactile (keys, taps and shutters; default) or cinematic (the wider range)', (name: string) => {
    if (name !== 'cinematic' && name !== 'tactile') throw new Error('Unknown sound palette');
    return name;
  })
  .option('--sfx-density <factor>', '1 to 3: how many sound cues, preserving speech gaps (default 2.6; 1 with cinematic)', num(1, 3))
  .option('--sfx-db <dB>', 'adjust effects relative to the automatic mix (-24 to +6 dB)', num(-24, 6))
  .option('--accent <colour>', 'colour for key words and highlights instead of the one picked from the footage: hex or yellow, white, orange, red, pink, green, blue, cyan, purple', accentColour)
  .option('--no-accent', 'do not colour key words with the scene accent')
  .option('--uppercase', 'upper-case all words')
  .option('--ghost', 'show upcoming words dim before they are spoken')
  .addOption(new Option('--align <how>', 'line alignment').choices(['auto', 'center', 'left', 'right']))
  .option('--uniform', 'same size for every word')
  .option('--single-line', 'keep each caption on one line')
  .option('--scale <n>', 'text size multiplier', num(0.3, 3))
  .option('--bg [hex]', 'box behind each caption (default black)')
  .option('--bg-opacity <n>', 'box opacity', num(0.1, 1))
  .option('--stroke [hex]', 'outline around letters (default black)')
  .option('--stroke-width <px>', 'outline width', num(0, 8))
  .option('--no-shadow', 'remove the soft drop shadow')
  .option('--depth <mode>', 'speaker protection is always on')
  .option('--visual-director', 'direct typography and motion from the story, speech and available space')
  .option('--visual-story <source>', 'enable visual direction: auto or off (the rules alone), or a story JSON for the same edit')
  .option('--no-director', 'same key-word treatment on every caption (no per-caption variety)')
  .option('--seed <n>', 'pick a different take of the per-caption variety', num(0, 1e9))
  .option('--density <share>', 'block looks (cascade): share of captions composed as a block, 0 to 1; the rest stay plain (default 0.55)', num(0, 1))
  .option('--safe-area <area>', 'strict safe area: social, none, or top,right,bottom,left fractions (portrait defaults to social with a chest fallback)')
  .option('--avoid <list>', 'what captions keep clear of besides faces: text,objects,salient (default all), or none', (v: string) => {
    try {
      return parseAvoid(v);
    } catch (e) {
      throw new InvalidArgumentError(e instanceof Error ? e.message : String(e));
    }
  })
  .option('--min-words <n>', 'fewest words per caption', num(1, 8))
  .option('--max-words <n>', 'most words per caption', num(1, 8))
  .option('-t, --transcript <file>', 'use an existing transcript (.srt, .vtt, WhisperX/Scribe/cinecap .json) instead of transcribing')
  .option('-m, --model <name>', 'speech model. auto (default): Turbo, quantized (574 MB, downloaded once). small: lighter, for slow CPU-only machines. verify: small checked against Turbo. Or large-v3-turbo, medium, base, or a .bin path', 'auto')
  .option('-l, --language <code>', 'spoken language, e.g. en or fr (default: detect)')
  .option('--vocab <words>', VOCAB_HELP)
  .option('--fix <wrong=right>', FIX_HELP, collectFix, [] as string[])
  .option('--llm <provider:model>', 'pick key words with an LLM, e.g. anthropic:claude-haiku-5-5 (key from env)', parseLlm)
  .option('--timeline <file>', 'also save the editable timeline JSON')
  .option('--srt <file>', 'also save an SRT sidecar')
  .option('--vtt <file>', 'also save a WebVTT sidecar with word timings')
  .option('--preview <dir>', 'also write an HTML preview player')
  .option('--from <s>', 'start time in seconds', num(0, 1e6))
  .option('--to <s>', 'end time in seconds', num(0, 1e6))
  .option('--crf <n>', 'H.264 quality (lower = better)', num(0, 51))
  .option('-q, --quiet', 'no progress output')
  .action(async (input: string, o: Record<string, any>) => {
    if (!existsSync(input)) throw new InvalidArgumentError(`file not found: ${input}`);
    const style: Partial<StyleOptions> = soundOptions(o);
    if (o.sfxDb != null || o.soundTake != null || o.sfxDensity != null || o.sfxPalette) style.sfx ??= true;
    if (o.animation) style.animation = o.animation;
    if (o.position) style.position = o.position;
    if (o.font1) style.font1 = o.font1;
    if (o.font2) style.font2 = o.font2;
    if (o.color) style.colorOverride = o.color;
    if (o.accent === false) style.accentKeyWords = false;
    if (typeof o.accent === 'string') style.accentOverride = o.accent;
    if (Array.isArray(o.fx) && o.fx.length > 0) style.fx = o.fx;
    else if (o.fx === 'auto' || (o.fx !== 'none' && (o.preset || !(o.visualDirector || o.visualStory)))) style.fxAuto = true;
    if (o.ghost) style.upcoming = 'ghost';
    if (o.align) style.lineAlign = o.align;
    if (o.uppercase) style.uppercase = true;
    if (o.uniform) style.uniformSize = true;
    if (o.singleLine) style.singleLine = true;
    if (o.scale) style.scale = o.scale;
    if (o.bg !== undefined) {
      style.textBg = {
        enabled: true,
        color: typeof o.bg === 'string' ? hex(o.bg) : '#000000',
        opacity: o.bgOpacity ?? 0.6,
        radius: 10,
      };
    }
    if (o.stroke !== undefined || o.strokeWidth !== undefined) {
      style.stroke = {
        enabled: true,
        color: typeof o.stroke === 'string' ? hex(o.stroke) : '#000000',
        width: o.strokeWidth ?? 2,
      };
    }
    if (o.depth) {
      if (o.depth !== 'always' && o.depth !== 'auto') throw new Error('Speaker protection is permanent. Remove --depth off.');
      style.depth = 'always';
    }
    if (o.director === false) style.director = 'off';
    if (o.seed !== undefined) style.seed = o.seed;
    if (o.density !== undefined) style.lockupDensity = o.density;
    if (o.safeArea) style.safeArea = parseSafeArea(o.safeArea);
    if (o.shadow === false) style.shadow = { enabled: false, color: '#000000', blur: 0, opacity: 0 };

    const mode: 'burn' | 'overlay' = o.overlay ? 'overlay' : 'burn';
    const ui = makeProgress(Boolean(o.quiet));
    const started = Date.now();
    const result = await captionVideo({
      input,
      preset: o.preset,
      visualDirector: o.visualDirector,
      visualStory: o.visualStory,
      output: o.video === false ? undefined : (o.output ?? defaultOutput(input, mode)),
      mode,
      transcript: o.transcript,
      model: o.model,
      language: o.language,
      vocab: o.vocab,
      fixes: o.fix,
      style,
      avoid: o.avoid,
      grouping: {
        ...(o.minWords !== undefined && { minWords: o.minWords }),
        ...(o.maxWords !== undefined && { maxWords: o.maxWords }),
      },
      llm: o.llm,
      fonts: o.fontFile,
      timelineOut: o.timeline,
      srtOut: o.srt,
      vttOut: o.vtt,
      previewDir: o.preview,
      fromMs: o.from !== undefined ? o.from * 1000 : undefined,
      toMs: o.to !== undefined ? o.to * 1000 : undefined,
      crf: o.crf,
      log: ui.log,
      progress: ui.progress,
    });
    ui.done();
    const secs = ((Date.now() - started) / 1000).toFixed(1);
    if (!o.quiet) {
      process.stderr.write(`✓ ${result.groups.length} captions in ${secs}s${result.output ? ` → ${result.output}` : ''}\n`);
      if (result.previewHtml) process.stderr.write(`  preview: ${result.previewHtml}\n`);
    }
  });

program
  .command('transcribe')
  .description('transcribe a video to cinecap transcript JSON (word timings) and print its text; fix it, then caption with -t')
  .argument('<input>', 'video (or audio) file')
  .option('-o, --output <file>', 'transcript JSON to write (default: <input>.transcript.json)')
  .option('-m, --model <name>', 'speech model. auto (default): Turbo, quantized (574 MB, downloaded once). small: lighter, for slow CPU-only machines. verify: small checked against Turbo. Or large-v3-turbo, medium, base, or a .bin path', 'auto')
  .option('-l, --language <code>', 'spoken language, e.g. en or fr (default: detect)')
  .option('--vocab <words>', VOCAB_HELP)
  .option('--fix <wrong=right>', FIX_HELP, collectFix, [] as string[])
  .option('-q, --quiet', 'no progress output')
  .addHelpText(
    'after',
    `
The JSON has one word per line: edit a word's text and it keeps its time; add {"text": "…"}
with no times and it is placed between its neighbours. Then: cinecap <input> -t <file.json>`,
  )
  .action(async (input: string, o: Record<string, any>) => {
    if (!existsSync(input)) throw new InvalidArgumentError(`file not found: ${input}`);
    const ui = makeProgress(Boolean(o.quiet));
    const { transcript } = await getTranscript({
      input,
      model: o.model,
      language: o.language,
      vocab: o.vocab,
      fixes: o.fix,
      log: ui.log,
      progress: ui.progress,
    });
    ui.done();
    const p = parse(resolve(input));
    const output = resolve(o.output ?? join(p.dir, `${p.name}.transcript.json`));
    await mkdir(dirname(output), { recursive: true });
    await writeFile(output, formatTranscriptJson(transcript));
    process.stdout.write(`${transcriptText(transcript.words)}\n`);
    if (!o.quiet) process.stderr.write(`✓ ${transcript.words.length} words, language ${transcript.language} → ${output}\n`);
  });


program
  .command('sound')
  .description('audition a timeline as a WAV and print the cue list as JSON')
  .argument('<timeline>', 'timeline JSON from --timeline')
  .requiredOption('-o, --output <file>', 'output .wav')
  .option('--sfx [folder]', 'sound effects from this folder; with none, your own sounds in ~/.config/cinecap/sfx if any, else the built-in ones')
  .option('--sound-take <n>', 'select a repeatable alternate sound arrangement without changing captions', soundTake)
  .option('--sfx-palette <name>', 'tactile (keys, taps and shutters; default) or cinematic (the wider range)', (name: string) => {
    if (name !== 'cinematic' && name !== 'tactile') throw new Error('Unknown sound palette');
    return name;
  })
  .option('--sfx-density <factor>', '1 to 3: how many sound cues, preserving speech gaps (default 2.6; 1 with cinematic)', num(1, 3))
  .option('--sfx-db <dB>', 'adjust effects relative to the automatic mix (-24 to +6 dB)', num(-24, 6))
  .action(async (path: string, o: Record<string, any>) => {
    const timeline = JSON.parse(await readFile(resolve(path), 'utf8')) as Timeline;
    if (timeline.version !== 1) throw new Error('Unsupported timeline version');
    if (!/\.wav$/i.test(o.output)) throw new Error('Sound auditions require a .wav output');
    Object.assign(timeline.style, soundOptions(o));
    if (!timeline.style.sfx) timeline.style.sfx = true;
    const cues = await auditionSound(timeline, resolve(o.output));
    process.stdout.write(JSON.stringify(cues, null, 2) + '\n');
  });

program
  .command('render')
  .description('render a saved (and possibly hand-edited) timeline JSON')
  .argument('<timeline>', 'timeline JSON from --timeline')
  .requiredOption('-o, --output <file>', 'output video')
  .option('--sfx [folder]', 'sound effects from this folder; with none, your own sounds in ~/.config/cinecap/sfx if any, else the built-in ones')
  .option('--sound-take <n>', 'select a repeatable alternate sound arrangement without changing captions', soundTake)
  .option('--sfx-palette <name>', 'tactile (keys, taps and shutters; default) or cinematic (the wider range)', (name: string) => {
    if (name !== 'cinematic' && name !== 'tactile') throw new Error('Unknown sound palette');
    return name;
  })
  .option('--sfx-density <factor>', '1 to 3: how many sound cues, preserving speech gaps (default 2.6; 1 with cinematic)', num(1, 3))
  .option('--sfx-db <dB>', 'adjust effects relative to the automatic mix (-24 to +6 dB)', num(-24, 6))
  .option('--overlay', 'transparent overlay instead of burn-in')
  .option('--font-file <path>', 'extra font file or folder (repeatable)', collect, [] as string[])
  .option('--crf <n>', 'H.264 quality', num(0, 51))
  .action(async (timeline: string, o: Record<string, any>) => {
    const ui = makeProgress(false);
    await renderTimelineFile(timeline, {
      sound: soundOptions(o),
      output: o.output,
      mode: o.overlay ? 'overlay' : 'burn',
      fonts: o.fontFile,
      crf: o.crf,
      progress: (p) => ui.progress('render', p),
    });
    ui.done();
    process.stderr.write(`✓ ${o.output}\n`);
  });

program
  .command('fonts')
  .description('list available font families')
  .option('--font-file <path>', 'extra font file or folder (repeatable)', collect, [] as string[])
  .action((o: Record<string, any>) => {
    for (const f of registerFonts(o.fontFile)) process.stdout.write(`${f}\n`);
  });

program
  .command('presets')
  .description('list the looks (presets): what each one is and the kind of video it suits')
  .option('--json', 'machine-readable list: name, use, description, block (composes phrases as blocks)')
  .action((o: { json?: boolean }) => {
    if (o.json) {
      const list = Object.entries(PRESETS).map(([name, p]) => ({ name, use: p.use, description: p.description, block: !!p.style.lockup }));
      process.stdout.write(`${JSON.stringify(list, null, 2)}\n`);
      return;
    }
    for (const [name, p] of Object.entries(PRESETS)) process.stdout.write(`${name.padEnd(12)} ${p.use}. ${p.description}\n`);
  });

program
  .command('export')
  .description('export a saved timeline as editable captions for an editing app: live text an editor can retype, restyle, move and retime')
  .argument('<timeline>', 'timeline JSON from --timeline')
  .addOption(new Option('--to <app>', 'aftereffects: a script (.jsx) that builds one text layer per word. finalcut: an FCPXML project, one title per word. resolve: the same FCPXML, which DaVinci Resolve imports. premiere: subtitles (.srt) to upgrade to graphics in Premiere').choices(['aftereffects', 'finalcut', 'resolve', 'premiere']).default('aftereffects'))
  .option('-o, --output <file>', 'file to write (default: next to the timeline)')
  .option('--video <file>', 'the recording to place under the captions (default: the one the timeline was made from)')
  .action(async (timelinePath: string, o: { to: 'aftereffects' | 'finalcut' | 'resolve' | 'premiere'; output?: string; video?: string }) => {
    const file = resolve(timelinePath);
    const timeline = JSON.parse(await readFile(file, 'utf8')) as Timeline;
    if (timeline.version !== 1) throw new Error(`Unsupported timeline version ${String(timeline.version)}`);
    const stem = file.replace(/(\.timeline)?\.json$/i, '');
    const video = o.video ? resolve(o.video) : undefined;
    const captions = aeCaptions(timeline);
    const words = captions.reduce((n, c) => n + c.words.length, 0);
    const say = (line: string) => process.stdout.write(`${line}\n`);
    if (o.to === 'aftereffects') {
      const output = resolve(o.output ?? `${stem}.jsx`);
      await writeFile(output, afterEffectsScript(timeline, video));
      say(`✓ ${captions.length} captions, ${words} words → ${output}`);
      say(`  In After Effects: File > Scripts > Run Script File. Fonts it uses: ${aeFonts(captions).join(', ')}`);
      say('  The font files are in cinecap\'s assets/fonts folder (free, SIL Open Font License); the script finds each face under either of its names.');
      say('  For Premiere Pro: import the After Effects project into Premiere (Dynamic Link) to use the composition there.');
    } else if (o.to === 'finalcut' || o.to === 'resolve') {
      const output = resolve(o.output ?? `${stem}.fcpxml`);
      await writeFile(output, fcpxml(timeline, { videoPath: video }));
      say(`✓ ${captions.length} captions, ${words} words as titles → ${output}`);
      say(o.to === 'finalcut' ? '  In Final Cut Pro: File > Import > XML.' : '  In DaVinci Resolve: File > Import > Timeline, and choose the .fcpxml file.');
      say(`  Fonts to install first: ${[...new Set(captions.flatMap((c) => c.words.map((w) => w.family)))].sort().join(', ')} (in cinecap's assets/fonts folder)`);
      say('  Each title sits on its word\'s baseline, sized for the project. Compare the first few with the cinecap render.');
    } else {
      const output = resolve(o.output ?? `${stem}.srt`);
      await writeFile(output, toSrt(timeline.groups.filter((g) => g.words.length > 0) as unknown as CaptionGroup[]));
      say(`✓ ${captions.length} captions → ${output}`);
      say('  In Premiere Pro: import the .srt, drag it onto the sequence, then Graphics and Titles > Upgrade Captions to Graphics.');
      say('  That gives editable text with one style for all of it. For every word styled and placed, use --to aftereffects and bring the composition into Premiere.');
    }
  });

program
  .command('mix')
  .description('weave a few looks through one video: each passage takes the look that suits what is being said')
  .argument('<input>', 'video file')
  .option('-o, --output <file>', 'video to write (default: <input>.mix.mp4)')
  .option('--looks <names>', 'the looks to weave, comma list (see cinecap presets), e.g. hero,cascade,headline')
  .option('--count <n>', 'or just how many looks, 2 to 6: cinecap picks them (default 3)', num(1, 13))
  .option('--seed <n>', 'another take: different passage lengths and block arrangements', num(0, 1e9))
  .addOption(new Option('--pace <pace>', 'attention: the look changes every caption or two (1.5 to 3.5 s, longer for looks that need it); calm: passages of 4 to 11 s').choices(['attention', 'calm']).default('attention'))
  .option('--sfx [folder]', 'sound effects from this folder; with none, your own sounds in ~/.config/cinecap/sfx if any, else the built-in ones')
  .option('--sound-take <n>', 'select a repeatable alternate sound arrangement without changing captions', soundTake)
  .option('--sfx-palette <name>', 'tactile (keys, taps and shutters; default) or cinematic (the wider range)', (name: string) => {
    if (name !== 'cinematic' && name !== 'tactile') throw new Error('Unknown sound palette');
    return name;
  })
  .option('--sfx-density <factor>', '1 to 3: how many sound cues, preserving speech gaps (default 2.6; 1 with cinematic)', num(1, 3))
  .option('--sfx-db <dB>', 'adjust effects relative to the automatic mix (-24 to +6 dB)', num(-24, 6))
  .option('--timeline <file>', 'also write the timeline JSON: the mix is one edit, editable and replayable with cinecap render')
  .option('--open <look>', 'the look that opens the video (default: hero, else cascade; karaoke never opens unless named here)')
  .option('-t, --transcript <file>', 'use an existing transcript instead of transcribing')
  .option('-m, --model <name>', 'speech model (see caption --help)', 'auto')
  .option('-l, --language <code>', 'spoken language, e.g. en or fr (default: detect)')
  .option('--vocab <words>', VOCAB_HELP)
  .option('--json', 'print the plan (which look plays when, and why) as JSON')
  .action(async (input: string, o: { sfx?: boolean | string; sfxDb?: number; sfxDensity?: number; sfxPalette?: 'cinematic' | 'tactile'; soundTake?: number; output?: string; looks?: string; count?: number; seed?: number; pace?: 'attention' | 'calm'; timeline?: string; open?: string; transcript?: string; model?: string; language?: string; vocab?: string; json?: boolean }) => {
    const inPath = resolve(input);
    const output = resolve(o.output ?? inPath.replace(/\.[^./\\]+$/, '') + '.mix.mp4');
    const looks = o.looks ? o.looks.split(',').map((x) => x.trim()).filter(Boolean) : o.count ?? 3;
    const result = await mixVideo({
      input: inPath, output, looks, sound: soundOptions(o), seed: o.seed, pace: o.pace, open: o.open, timelineOut: o.timeline ? resolve(o.timeline) : undefined,
      transcript: o.transcript ? resolve(o.transcript) : undefined, model: o.model, language: o.language, vocab: o.vocab,
      log: (stage, detail) => { if (!o.json) process.stderr.write(`• ${stage}  ${detail ?? ''}\n`); },
    });
    if (o.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else process.stdout.write(`✓ ${result.plan.length} turns in ${result.looks.length} looks (${result.looks.join(', ')}) → ${result.output}\n`);
  });

program
  .command('looks')
  .description('show every look on a frame of your own video, as one labelled image to choose from')
  .argument('<input>', 'video file')
  .option('-o, --output <file>', 'image to write, .jpg or .png (default: <input>.looks.jpg)')
  .option('--at <s>', 'moment of the video to show, in seconds (default: the strongest caption in the first seconds)', num(0, 1e7))
  .option('--only <names>', 'only these looks, comma list, in this order')
  .option('-t, --transcript <file>', 'use an existing transcript instead of transcribing')
  .option('-m, --model <name>', 'speech model (see caption --help)', 'auto')
  .option('-l, --language <code>', 'spoken language, e.g. en or fr (default: detect)')
  .option('--vocab <words>', VOCAB_HELP)
  .option('--reel', 'make a video instead: the whole recording, a different look in each section, named in the corner')
  .option('--no-labels', 'with --reel: leave the look names off')
  .option('--no-titles', 'with --reel: no title card as each look starts')
  .option('--title-sound <file>', 'with --reel: sound played as each title arrives, or "none" (default: the bundled swish)')
  .option('--json', 'print the list of looks and their tile numbers as JSON')
  .action(async (input: string, o: { reel?: boolean; labels?: boolean; titles?: boolean; titleSound?: string; output?: string; at?: number; only?: string; transcript?: string; model?: string; language?: string; vocab?: string; json?: boolean }) => {
    const inPath = resolve(input);
    if (o.reel) {
      const out = resolve(o.output ?? inPath.replace(/\.[^./\\]+$/, '') + '.looks.mp4');
      const reel = await looksReel({
        input: inPath, output: out, only: o.only?.split(',').map((x) => x.trim()).filter(Boolean), labels: o.labels, titles: o.titles,
        titleSound: o.titleSound === undefined || o.titleSound === 'none' ? o.titleSound : resolve(o.titleSound),
        transcript: o.transcript ? resolve(o.transcript) : undefined, model: o.model, language: o.language, vocab: o.vocab,
        log: (stage, detail) => { if (!o.json) process.stderr.write(`• ${stage}  ${detail ?? ''}\n`); },
      });
      if (o.json) process.stdout.write(`${JSON.stringify(reel, null, 2)}\n`);
      else {
        for (const r of reel.sections) process.stdout.write(`${r.fromS.toFixed(1).padStart(6)}–${r.toS.toFixed(1).padEnd(6)} ${r.name.padEnd(12)} ${r.use}\n`);
        process.stdout.write(`✓ ${reel.sections.length} looks in one video → ${reel.output}\n`);
      }
      return;
    }
    const output = resolve(o.output ?? inPath.replace(/\.[^./\\]+$/, '') + '.looks.jpg');
    const result = await looksSheet({
      input: inPath, output, atMs: o.at === undefined ? undefined : Math.round(o.at * 1000),
      only: o.only?.split(',').map((s) => s.trim()).filter(Boolean),
      transcript: o.transcript ? resolve(o.transcript) : undefined, model: o.model, language: o.language, vocab: o.vocab,
      log: (stage, detail) => { if (!o.json) process.stderr.write(`• ${stage}  ${detail ?? ''}\n`); },
    });
    if (o.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else {
      for (const l of result.looks) process.stdout.write(`${String(l.tile).padStart(2)}. ${l.name.padEnd(12)} ${l.use}\n`);
      process.stdout.write(`✓ ${result.looks.length} looks → ${result.output}\n`);
    }
  });

program.parseAsync().catch((err: unknown) => {
  process.stderr.write(`\n✗ ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
