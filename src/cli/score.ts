import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Option, type Command } from 'commander';

import type { Timeline } from '../core/types.js';
import { groupStyle, wordAppearMs } from '../render/animate.js';
import { hasFx, KEY_FX } from '../render/fx.js';
import { prepareSound, soundPlays } from '../render/sfx.js';

const script = fileURLToPath(new URL('../../scripts/sound-study/score.py', import.meta.url));
const library = join(homedir(), 'Music', 'Cinecap-Library');

async function runStudy(root: string, args: string[]): Promise<void> {
  const python = process.env.CINECAP_PYTHON || join(resolve(root), '.venv', 'bin', 'python');
  if (!process.env.CINECAP_PYTHON && !existsSync(python)) {
    throw new Error('Set up the optional sound models and Python environment in scripts/sound-study/README.md');
  }
  await new Promise<void>((accept, reject) => {
    const child = spawn(python, [script, '--library', resolve(root), ...args], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code === 0) accept();
      else reject(new Error('Sound study failed. Check the library, media and output paths above.'));
    });
  });
}

interface ScoreOptions {
  output: string;
  library: string;
  brief?: string;
  review?: string;
  story: string;
  musicCoverage: string;
  transcript?: string;
  picture?: string;
  captions?: string;
  dramatic?: boolean;
  shortForm?: boolean;
}

async function captionCues(video: string, path: string, shortForm = false): Promise<string> {
  const timeline = JSON.parse(await readFile(resolve(path), 'utf8')) as Timeline;
  if (timeline.version !== 1 || !timeline.video || !timeline.style || !Array.isArray(timeline.groups)) {
    throw new Error('Expected a Cinecap v1 caption timeline');
  }
  timeline.video.path = resolve(video);
  timeline.style.sfx = true;
  const { durationMs, hasAudio } = timeline.video;
  const { cues, files, info, sfxDb } = await prepareSound('ffmpeg', timeline, hasAudio);
  const plays = soundPlays(cues, files, { fromMs: 0, durMs: durationMs, info, sfxDb });
  // Measure visual emphasis independently of the proposed sound.
  const graphics = shortForm ? timeline.groups.flatMap((group) => {
    const style = groupStyle(timeline.style, group);
    return group.words
      .filter((w) => w.fontSizePx >= 0.08 * timeline.video.height || KEY_FX.some((fx) => hasFx(style, w, fx)))
      .map((w) => wordAppearMs(w, group));
  }) : [];
  return JSON.stringify({
    durationMs,
    directed: timeline.groups.some((g) => g.words.some((w) => w.sound)),
    cues: plays.map((p) => ({
      ...(shortForm ? { graphic: graphics.some((ms) => Math.abs(ms - p.atMs) <= 200) } : {}),
      file: basename(p.file), at: p.atMs / 1000, sync: (p.atMs - p.startMs) / 1000,
      length: p.tail, rate: p.rate, highpass: p.hp ?? 36,
      // The scorer measures each sound again, so remove the renderer's normalization.
      level: -22 + 20 * Math.log10(p.gain / info[p.file]!.gain),
    })),
  });
}

export function registerScore(program: Command): void {
  program.command('score')
    .description('rank and mix accompaniments for a short video using the optional local sound models')
    .argument('<video>')
    .requiredOption('-o, --output <file>', 'new .mp4 output with an editable plan and isolated sound stem')
    .option('--review <file>', 'write a blind .html comparison for preference learning')
    .option('--brief <text>', 'intended feeling or musical direction in English')
    .addOption(new Option('--story <mode>', 'infer an emotional arc locally when installed')
      .choices(['auto', 'on', 'off']).default('auto'))
    .addOption(new Option('--music-coverage <mode>', 'keep the score to the end or allow voice-only passages')
      .choices(['full', 'adaptive']).default('full'))
    .option('-t, --transcript <file>', 'use a timed Cinecap transcript for story analysis')
    .option('--library <folder>', 'local sound index, models and personal votes', library)
    .option('--picture <video>', 'copy video from a matching caption render while scoring the original')
    .option('--captions <timeline.json>', 'add built-in SFX timed to the caption timeline')
    .option('--short-form', 'apply the experimental short-form effects model')
    .option('--dramatic', 'request a dramatic opening accent when dialogue allows')
    .action(async (video: string, opts: ScoreOptions) =>
      runStudy(opts.library, [
        'score', resolve(video), '-o', resolve(opts.output), '--story', opts.story,
        '--music-coverage', opts.musicCoverage,
        ...(opts.picture ? ['--picture', resolve(opts.picture)] : []),
        ...(opts.captions ? ['--caption-cues', await captionCues(video, opts.captions, opts.shortForm)] : []),
        ...(opts.shortForm ? ['--short-form'] : []),
        ...(opts.dramatic ? ['--dramatic'] : []),
        ...(opts.transcript ? ['--transcript', resolve(opts.transcript)] : []),
        ...(opts.review ? ['--review', resolve(opts.review)] : []),
        ...(opts.brief ? ['--brief=' + opts.brief] : [])]));

  program.command('learn-sound')
    .description('update the personal ranking model from saved blind review choices')
    .argument('<ballots...>', 'JSON exports from score --review')
    .option('--library <folder>', 'local sound index, models and personal votes', library)
    .action((paths: string[], opts: { library: string }) =>
      runStudy(opts.library, ['learn', ...paths.map((p) => resolve(p))]));
}
