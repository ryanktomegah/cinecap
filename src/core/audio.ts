// A burn starts at the picture's first frame, and everything in it is timed from there. A file's
// audio track is not always in step with that: it can start after the picture does (a screen
// recording, a clip cut out of a longer one) or leave a stretch out, timestamps included. Read
// sample after sample, such a track runs early from there on.
//
// Where a track needs silence to be in step is decided once, here, in code, from one listing of
// its frames. The words (samples in memory), the voice of a mix and the voice's loudness over
// time (ffmpeg filters) all take that one answer, so they cannot disagree.
//
// The rule only ever adds silence: before a track that starts after the picture, and where its
// timestamps skip ahead by a tenth of a second or more and stay ahead. No sample of a track is
// dropped or stretched. What else timestamps do is left out of it: running slow or fast against
// the samples as a drifting recorder's do, wobbling, falling back, one stray value that the next
// ones take back. Sound that starts before the picture is left where it is, and the picture
// is held until its turn comes (picture.ts).
import { execFile, spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';

const exec = promisify(execFile);

/** A forward skip this long in a track's timestamps is a stretch the track holds no audio for. */
const HOLE_S = 0.1;
/** A track this close to its place is in place. */
const SLACK_S = 0.001;
/** A skip is a hole when the timestamps are still ahead this long after the silence it asks for. */
const STAYS_S = 1;
/** Timestamps that ask for more silence than this are damage, whatever length the picture has: the track is then read as it came. */
const MOST_S = 3 * 3600;
/** More holes than this in one track would not fit a mix's filters: the track is then read as it came. */
const MOST_HOLES = 2000;
/** How much sooner than its count a silence may go in, to land on the frame that starts there. */
const EDGE_S = 0.005;

/** The audio a listing is made of: the first audio track, mono, at whisper's rate. */
export const HEARD_HZ = 16000;
export const HEARD = ['-vn', '-map', '0:a:0', '-ac', '1', '-ar', String(HEARD_HZ), '-c:a', 'pcm_s16le'];

/** One decoded frame of a track: the sample its timestamp puts its start at, and the samples it holds. */
export interface AudioFrame { at: number; samples: number }
/** Silence that goes in before the track's own sample number `before`; both counts at one rate. */
export interface Silence { before: number; samples: number }

/** framecrc writes this for a frame without a timestamp. */
const UNSTAMPED = 2 ** 62;

/**
 * Reads ffmpeg's framecrc listing (stream, dts, pts, duration, size, checksum) piece by piece:
 * the frames of its stream 0 with their timestamps counted in samples, and the earliest
 * timestamp of each stream in seconds. A frame without a timestamp follows on from the one
 * before. A long track's listing is too large to hold as one string.
 */
export function frameReader(sampleRate: number) {
  const frames: AudioFrame[] = [];
  const tick: Array<[number, number]> = []; // one tick of each stream's time base, as a fraction of a second
  const first: Array<number | null> = [];
  let follows = 0;
  let rest = '';
  const line = (text: string) => {
    const tb = /^#tb (\d+): (\d+)\/(\d+)/.exec(text);
    if (tb) tick[Number(tb[1])] = [Number(tb[2]), Number(tb[3])];
    if (!text || text.startsWith('#')) return;
    const field = text.split(',');
    const [stream, pts, length] = [Number(field[0]), Number(field[2]), Number(field[3])];
    if (!Number.isInteger(stream) || !Number.isFinite(pts) || !Number.isFinite(length)) return;
    const [num, den] = tick[stream] ?? [1, 1];
    const stamped = Math.abs(pts) < UNSTAMPED;
    if (stamped && (first[stream] == null || (pts * num) / den < first[stream]!)) first[stream] = (pts * num) / den;
    if (stream !== 0) return;
    // Multiplied before it is divided: 576 ticks of 1/16000 at 16 kHz are 576 samples, not
    // 576.0000000000001, and a track's frames add up to its samples.
    const count = (ticks: number) => (ticks * num * sampleRate) / den;
    const at = stamped ? count(pts) : follows;
    const samples = count(length);
    frames.push({ at, samples });
    follows = at + samples;
  };
  return {
    push(chunk: string) {
      const lines = (rest + chunk).split('\n');
      rest = lines.pop()!;
      lines.forEach(line);
    },
    done() {
      if (rest) line(rest);
      rest = '';
      return { frames, first: (stream: number) => first[stream] ?? null };
    },
  };
}

/** The frames of a whole framecrc listing. */
export function parseFrames(listing: string, sampleRate: number): AudioFrame[] {
  const reader = frameReader(sampleRate);
  reader.push(listing);
  return reader.done().frames;
}

type Listing = ReturnType<ReturnType<typeof frameReader>['done']>;

/**
 * Runs ffmpeg and reads the framecrc listing it writes to its standard output, and with `two`
 * the second one it writes to pipe:3. With `whatever`, what was listed stands even when ffmpeg
 * ends in an error.
 */
export function listed(ffmpeg: string, args: string[], two = false, whatever = false): Promise<[Listing, Listing]> {
  return new Promise((resolve, reject) => {
    const readers = [frameReader(HEARD_HZ), frameReader(HEARD_HZ)] as const;
    const child = spawn(ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe', ...(two ? ['pipe' as const] : [])] });
    let said = '';
    child.stdout!.setEncoding('utf8').on('data', (chunk: string) => readers[0].push(chunk));
    (child.stdio[3] as Readable | undefined)?.setEncoding('utf8').on('data', (chunk: string) => readers[1].push(chunk));
    child.stderr!.setEncoding('utf8').on('data', (chunk: string) => { said = (said + chunk).slice(-2000); });
    child.on('error', reject);
    child.on('close', (code) => code === 0 || whatever
      ? resolve([readers[0].done(), readers[1].done()])
      : reject(new Error(`${ffmpeg} exited with code ${String(code)}: ${said.trim()}`)));
  });
}

/** What the rule needs to know of the picture, in seconds. */
export interface Picture {
  /** How long after the picture's first frame the track's first sample comes; negative when it comes before. */
  soundAfterS?: number | null;
  /** How long the picture runs. */
  lengthS?: number | null;
  /** A container that counts time from the earliest track in use (core/picture.ts). */
  restarts?: boolean;
}

/** A picture waits for its first keyframe, seconds at the most. A sound stamped further ahead of it than this is damage. */
const MOST_LEAD_S = 30;

/** How long the picture is held for sound that starts before it, in seconds; 0 when it is not, or when that is not believed. */
export function believedLead(picture: Picture): number {
  const leadS = Math.max(0, -(picture.soundAfterS ?? 0));
  return leadS <= MOST_LEAD_S && (picture.lengthS == null || leadS < picture.lengthS) ? leadS : 0;
}

/** How a track is put in step with the picture. */
export interface SoundClock {
  /** Each as the count of the track's own samples it goes in before, and its length. */
  silences: Silence[];
  /**
   * Some of the track's timestamps were not believed, by a tenth of a second or more at one
   * frame (a skip taken back, a frame stamped that far before the one it follows, damage).
   * Where they point cannot be trusted either: a seek by them may land anywhere, so such a
   * track is read from its first sample and cut by the count of its samples. Timestamps that
   * fall behind the samples a little at a time (frames stamped shorter than they are) are not
   * counted here: such a track is mixed as it always was.
   */
  unsteady: boolean;
}

/**
 * The silences that put a track in step with the picture. Without `soundAfterS` the listing's
 * own first timestamp says where the track starts.
 *
 * A skip is believed for as long as the timestamps stay ahead, and they are watched for as long
 * as the skip itself and a second more. One that the frames in that stretch take back by a tenth
 * of a second or more (half the skip, for a short one at the start) counts only for what is
 * left, and for nothing when that is under a tenth of a second. One taken back later than that
 * stands. A skip with under a tenth of a second of track after it has nothing to be believed by.
 * A hole takes in whatever the timestamps had drifted ahead by before it: what follows it lands
 * on its own timestamp.
 *
 * A silence that would run more than a second past the end of the picture is not put in, and
 * nothing after it is looked at: one flipped bit can ask for an hour of it, and whatever
 * follows has no picture to be in step with. The silences before it stand. That needs the
 * picture's length: without it only the limits of three hours and 2000 holes are left. Past
 * those, or when the skips take more than seven hours of track to watch, the track is read as
 * it came.
 */
export function clockOf(frames: AudioFrame[], sampleRate: number, picture: Picture = {}): SoundClock {
  const n = frames.length;
  if (n === 0) return { silences: [], unsteady: false };
  const [hole, slack, stays] = [HOLE_S * sampleRate, SLACK_S * sampleRate, STAYS_S * sampleRate];
  // Sound that starts before the picture is where time starts: the picture is held until its
  // turn comes (core/picture.ts), and ends that much later.
  const late = believedLead(picture) * sampleRate;
  const shift = picture.soundAfterS == null ? 0 : picture.soundAfterS * sampleRate + late - frames[0]!.at;
  const pictureEnds = picture.lengthS == null ? Infinity : late + picture.lengthS * sampleRate + stays;
  // Where each frame starts in the track, and how far ahead of that its timestamp puts it.
  const starts = new Float64Array(n);
  const ahead = new Float64Array(n);
  let read = 0;
  for (let i = 0; i < n; i++) {
    starts[i] = read;
    ahead[i] = frames[i]!.at + shift - read;
    read += frames[i]!.samples;
  }
  const silences: Silence[] = [];
  let added = 0;
  let unsteady = false;
  // Skips that are put in are watched for their own length and a second each: three hours and
  // 2000 seconds at the most. Twice that is left for the ones that are not; timestamps that take
  // more watching than that (built to be watched to the end of the track at every frame, they
  // would take minutes) are not followed at all.
  let watch = 2 * (MOST_S + MOST_HOLES * STAYS_S) * sampleRate;
  for (let i = 0; i < n; i++) {
    const step = i === 0 ? Infinity : frames[i]!.at - (frames[i - 1]!.at + frames[i - 1]!.samples);
    if (step <= -hole) unsteady = true;
    const lead = ahead[i]! - added;
    if (step < hole || lead <= slack) continue;
    // The least the frames after it are ahead by, over the skip's own length and a little more.
    let least = lead;
    for (let j = i + 1; j < n && starts[j]! < starts[i]! + lead + stays && least > slack; watch -= frames[j++]!.samples) least = Math.min(least, ahead[j]! - added);
    if (watch < 0) return { silences: [], unsteady: true };
    const endsTheTrack = i > 0 && read - starts[i]! < hole;
    const kept = endsTheTrack ? 0 : least > lead - Math.min(hole, lead / 2) ? lead : least >= hole ? least : 0;
    if (lead - kept >= hole) unsteady = true;
    const samples = Math.round(kept);
    if (samples <= slack) continue;
    if (starts[i]! + added + samples > pictureEnds) return { silences, unsteady: true };
    added += samples;
    silences.push({ before: starts[i]!, samples });
    if (added > MOST_S * sampleRate || silences.length > MOST_HOLES) return { silences: [], unsteady: true };
  }
  return { silences, unsteady };
}

/** The samples with those silences in them; the same array when there are none. */
export function withSilences(pcm: Int16Array, silences: Silence[]): Int16Array {
  if (silences.length === 0) return pcm;
  const out = new Int16Array(pcm.length + silences.reduce((n, s) => n + s.samples, 0));
  let from = 0;
  let to = 0;
  for (const s of silences) {
    out.set(pcm.subarray(from, s.before), to);
    to += s.before - from + s.samples;
    from = s.before;
  }
  out.set(pcm.subarray(from), to);
  return out;
}

/** ffmpeg arguments that list the first frame of a video's sound (standard output) and of its picture (pipe:3), read together from `fromS`. */
export const soundAndPicture = (video: string, fromS = 0, sound = true): string[] => ['-nostdin', '-v', 'error',
  ...(fromS > 0 ? ['-ss', fromS.toFixed(3)] : []), '-i', video, ...(sound ? [...HEARD, '-frames:a', '1', '-f', 'framecrc', 'pipe:1'] : []),
  '-map', '0:v:0', '-frames:v', '1', '-vf', 'scale=2:2', '-fps_mode', 'passthrough', '-enc_time_base', 'demux', '-f', 'framecrc', 'pipe:3'];

/**
 * Where a video's sound starts against its picture, and how long the picture runs. Both tracks
 * are read in one run, as a burn reads them: MPEG-TS, MPEG-PS and Ogg count their time from the
 * earliest track in use, so the sound read alone says nothing of its place there. The picture's
 * start is the first frame a decoder shows, as in a burn: a clip cut out without re-encoding
 * keeps the packets back to the keyframe before the cut, stamped before it and never shown. The
 * read runs to the first frame of each, however far into the file the sound starts. Both first
 * frames listed are an answer even when ffmpeg then ends in an error (a few damaged picture
 * packets ahead of the first good frame do that). Whatever cannot be told is null; the
 * picture's length needs ffprobe.
 */
export async function pictureOf(video: string, tools: { ffmpeg?: string; ffprobe?: string } = {}): Promise<Picture> {
  const ffmpeg = tools.ffmpeg ?? 'ffmpeg';
  const starts = listed(ffmpeg, soundAndPicture(video), true, true)
    .then(([heard, shown]) => {
      const [sound, picture] = [heard.first(0), shown.first(0)];
      return sound === null || picture === null ? null : sound - picture;
    }, () => null);
  const ffprobe = tools.ffprobe ?? (ffmpeg.endsWith('ffmpeg') ? ffmpeg.slice(0, -6) + 'ffprobe' : 'ffprobe');
  const length = exec(ffprobe, ['-v', 'error', '-select_streams', 'v:0',
    '-show_entries', 'stream=duration:stream_tags:format=duration,format_name', '-of', 'json', video], { maxBuffer: 1 << 22 })
    .then(({ stdout }) => {
      const j = JSON.parse(stdout) as { streams?: Array<{ duration?: string; tags?: Record<string, string> }>; format?: { duration?: string; format_name?: string } };
      // The picture's own length first: a damaged audio track stretches the file's. Matroska
      // keeps it in a tag when the muxer wrote one; a file that says it nowhere (NUT) gives the
      // file's length, and the check against damage is then only as good as that.
      const tag = Object.entries(j.streams?.[0]?.tags ?? {}).find(([k]) => /^duration/i.test(k))?.[1];
      const s = [Number(j.streams?.[0]?.duration), clockTime(tag), Number(j.format?.duration)].find((x) => Number.isFinite(x) && x > 0);
      return { lengthS: s ?? null, restarts: /^(mpegts|mpeg|ogg)$/.test(j.format?.format_name ?? '') };
    }, () => ({ lengthS: null, restarts: false }));
  return { soundAfterS: await starts, ...await length };
}

/** "01:10:00.500000000", as Matroska tags a track's length, in seconds; NaN for anything else. */
export function clockTime(text: string | undefined): number {
  const t = /^(\d+):(\d+):(\d+(?:\.\d+)?)$/.exec(text?.trim() ?? '');
  return t ? Number(t[1]) * 3600 + Number(t[2]) * 60 + Number(t[3]) : NaN;
}

const clocks = new Map<string, Promise<SoundClock>>();

/**
 * How a video's first audio track is put in step with its picture, its silences counted at
 * HEARD_HZ. One decode of the audio (about five seconds for an hour and a quarter), once per
 * file in a process. `frames` are that decode's when the caller already has them.
 */
export async function soundClock(video: string, o: { frames?: AudioFrame[]; ffmpeg?: string; ffprobe?: string } = {}): Promise<SoundClock> {
  const file = await stat(video);
  const key = `${video}\0${file.size}\0${file.mtimeMs}`;
  let clock = clocks.get(key);
  if (!clock) {
    const frames = o.frames
      ? Promise.resolve(o.frames)
      : listed(o.ffmpeg ?? 'ffmpeg', ['-nostdin', '-v', 'error', '-i', video, ...HEARD, '-f', 'framecrc', '-']).then(([r]) => r.frames);
    clock = Promise.all([frames, pictureOf(video, o)]).then(([f, picture]) => clockOf(f, HEARD_HZ, picture));
    if (clocks.size >= 64) clocks.clear();
    clocks.set(key, clock);
    clock.catch(() => clocks.delete(key));
  }
  return clock;
}

/**
 * ffmpeg audio filters that put those silences into a track read from its first sample, at
 * `rate`. A silence goes in at the frame that starts where it belongs: holes sit between a
 * track's frames. A frame that starts up to 5 ms sooner counts as that one (the listing and the
 * mix count at different rates), so with frames shorter than that the silence can go in that
 * much early. The filters go by the count of samples alone, so the track must come whole, from
 * its first sample: not after a seek.
 *
 * With `window` (seconds from the picture's first frame) that stretch comes out, starting at
 * zero, as far as the track has audio in it: silence the stretch would end with is left off, and
 * a stretch with none of the track in it gives no audio at all. A mix pads its voice anyway.
 *
 * Holes: timestamps that count the track's samples and step over each hole, then the gaps
 * filled. The resampler that fills them holds a whole gap in memory (about 1 MB a second), so
 * only gaps inside the window are made: a clip with a ten-minute hole in it costs 500 MB. The
 * silence before the track is the one that can be long (a track that starts minutes in), and
 * it is delayed in instead, which holds nothing.
 */
export function placed(silences: Silence[], rate: number, window?: { fromS: number; toS: number }): string {
  const count = (samples: number) => Math.round((samples * rate) / HEARD_HZ);
  const edge = Math.round(EDGE_S * rate);
  const lead = silences[0]?.before === 0 ? count(silences[0].samples) : 0;
  // ffmpeg reads a sum of a hundred terms in a row as a hundred sums one inside the other, and
  // gives up at the 99th: bracketed in halves it is never more than a dozen deep.
  const sum = (terms: string[]): string => terms.length <= 2 ? terms.join('+')
    : `(${sum(terms.slice(0, terms.length >> 1))})+(${sum(terms.slice(terms.length >> 1))})`;
  const holes = silences.slice(lead ? 1 : 0).map((s) => `gte(N,${count(s.before) - edge})*${count(s.samples)}`);
  const steps = holes.length ? `+${holes.length > 2 ? `(${sum(holes)})` : sum(holes)}` : '';
  // Until the delay at the end, time counts from the track's first sample: the lead is left out.
  const [from, to] = window ? [Math.round(window.fromS * rate) - lead, Math.round(window.toS * rate) - lead] : [0, null];
  const cut = to === null ? '' : `,atrim=${from > 0 ? `start_pts=${from}:` : ''}end_pts=${Math.max(0, to)}${from > 0 ? `,asetpts=PTS-${from}` : ''}`;
  // A delay with no frame to delay still writes its silence, without timestamps, and a mix goes
  // silent on those: none when the window ends before the track begins.
  const wait = window ? (to! > 0 ? -from : 0) : lead;
  return `asettb=1/${rate},asetpts='N${steps}'${cut},${FILL}${wait > 0 ? `,adelay=${wait}S:all=1` : ''}`;
}

// Silence wherever the timestamps are ahead of the samples, and only there: nothing is ever
// behind, so nothing is cut, and the two limits keep the resampler from stretching instead.
const FILL = `aresample=async=1:min_comp=${SLACK_S}:min_hard_comp=${SLACK_S}:first_pts=0`;
