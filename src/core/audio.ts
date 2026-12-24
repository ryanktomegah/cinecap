// The picture is on its file's clock. A file's audio track is not always: it can start after the
// file does (a screen recording, a clip cut out of a longer one) or leave a stretch out, timestamps
// included. Read sample after sample, such a track runs early from there on. Every place that
// reads a video's audio for its timing reads it by the one rule below: the mix as an ffmpeg
// filter, the words on samples already in memory.
//
// The rule only ever adds silence: before a track that starts after its file, and where its
// timestamps skip ahead by a tenth of a second or more. Whatever else timestamps do is left out
// of it (running slow or fast against the samples as a drifting recorder's do, wobbling, falling
// back, missing), and not one sample of a track is dropped or stretched for it.

/** A forward skip this long in a track's timestamps is a stretch the track holds no audio for. */
const HOLE_S = 0.1;
/** A track this close to its place is in place. */
const SLACK_S = 0.001;

// Step one of the filter: timestamps that follow on from the samples before them, except across
// a hole, where the track's own time is taken up again if it is ahead. ld(0) holds the samples
// consumed before the frame before; the result is rounded because asetpts cuts fractions off,
// one sample low now and then.
const follows = '(N-ld(0))/SR/TB';
const FOLLOW_ON = "asetpts='st(1,if(isnan(PREV_OUTPTS),PTS," +
  `if(gte(PTS-PREV_INPTS-${follows},${HOLE_S}/TB),max(PTS,PREV_OUTPTS+${follows}),PREV_OUTPTS+${follows})));st(0,N);round(ld(1))'`;

/**
 * ffmpeg audio filter that puts a track on its file's clock. Its second step adds silence
 * wherever the timestamps of the first are ahead of the samples (the start, a hole) and trims
 * what comes before the file's zero. After the first step nothing else is ever ahead or behind:
 * aresample=async=1 alone would cut a tenth of a second out of a voice each time a drifting track
 * got that far from its timestamps. A track that is in place passes sample for sample.
 *
 * ffmpeg builds its filters anew when a track changes format partway, and this one then takes
 * the time so far for a late start: use it where that already breaks the output (a mix), and
 * silencesOnFileClock where it must not (the words).
 */
export const ON_FILE_CLOCK = `${FOLLOW_ON},aresample=async=1:min_comp=${SLACK_S}:min_hard_comp=${SLACK_S}:first_pts=0`;

/** One decoded frame of a track: the sample its timestamp puts its start at, and the samples it holds. */
export interface AudioFrame { at: number; samples: number }

/**
 * The frames of ffmpeg's framecrc listing (stream, dts, pts, duration, size, checksum), with
 * their timestamps counted in samples.
 */
export function parseFrames(listing: string, sampleRate: number): AudioFrame[] {
  const frames: AudioFrame[] = [];
  let perTick = 1; // samples in one tick of the listing's time base
  for (const line of listing.split('\n')) {
    const tb = /^#tb 0: (\d+)\/(\d+)/.exec(line);
    if (tb) perTick = (Number(tb[1]) / Number(tb[2])) * sampleRate;
    if (!line || line.startsWith('#')) continue;
    const field = line.split(',');
    const [at, samples] = [Number(field[2]) * perTick, Number(field[3]) * perTick];
    if (Number.isFinite(at) && Number.isFinite(samples)) frames.push({ at, samples });
  }
  return frames;
}

/**
 * The same rule for a track read sample after sample: the silences that put it on its file's
 * clock, each as the count of the track's own samples it goes in before and its length.
 */
export function silencesOnFileClock(frames: AudioFrame[], sampleRate: number): Array<{ before: number; samples: number }> {
  const silences: Array<{ before: number; samples: number }> = [];
  let read = 0; // samples of the track so far
  let placed = 0; // where the next of them goes on the file's clock
  let followsAt: number | null = null; // where the frame before says the next one starts
  for (const f of frames) {
    const ahead = Math.round(f.at - placed);
    const hole = followsAt === null || f.at - followsAt >= HOLE_S * sampleRate;
    if (hole && ahead > SLACK_S * sampleRate) {
      silences.push({ before: read, samples: ahead });
      placed += ahead;
    }
    read += f.samples;
    placed += f.samples;
    followsAt = f.at + f.samples;
  }
  return silences;
}

/** The samples with those silences in them; the same array when there are none. */
export function withSilences(pcm: Int16Array, silences: Array<{ before: number; samples: number }>): Int16Array {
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
