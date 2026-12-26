// Times count from the start of a file. Its picture does not always start there: a clip cut out
// of a longer one without re-encoding keeps the sound from the cut on, and shows nothing until
// its first keyframe. A player holds the first frame until its time comes. So does everything
// here that reads the picture: the burn, the speaker masks, the shot cuts, the faces and the
// backdrop all take the one lead below, so they cannot disagree. Started at its first frame
// instead, the picture runs ahead of its own sound to the end.
import { stat } from 'node:fs/promises';
import { believedLead, listed, pictureOf, soundAndPicture } from './audio.js';

interface Lead {
  /** How long after the sound the picture's first shown frame comes, in seconds; 0 when it does not. */
  atS: number;
  /**
   * MPEG-TS, MPEG-PS and Ogg: a read of the picture alone counts from the picture, not from the
   * file, and a seek can land on a keyframe well after the time asked for.
   */
  restarts: boolean;
}

const leads = new Map<string, Promise<Lead>>();

/** A lead shorter than a frame is not one: no picture can be put nearer than that. */
const wholeFrames = (seconds: number, fps: number) => (fps > 0 && seconds * fps >= 0.95 ? seconds : 0);

/** What is known of a file's picture, read once per file in a process. */
async function leadOf(video: string, tools: { ffmpeg?: string; ffprobe?: string }): Promise<Lead> {
  const file = await stat(video).catch(() => null);
  const key = `${video}\0${file?.size}\0${file?.mtimeMs}`;
  let whole = leads.get(key);
  if (!whole) {
    whole = pictureOf(video, tools).then((p) => ({ atS: believedLead(p), restarts: p.restarts === true }));
    if (leads.size >= 64) leads.clear();
    leads.set(key, whole);
  }
  return whole;
}

/** How long after `fromS` a seek there gives its first frame. A file without sound is asked for its picture alone. */
async function landsAt(video: string, fromS: number, tools: { ffmpeg?: string }): Promise<number> {
  for (const sound of [true, false]) {
    const [, shown] = await listed(tools.ffmpeg ?? 'ffmpeg', soundAndPicture(video, fromS, sound), true, true).catch(() => [null, null] as const);
    const at = shown?.first(0);
    if (at != null) return Math.max(0, at);
  }
  return 0;
}

/**
 * How long the picture is still to be held when a video is read from `fromS`, in seconds; 0 for
 * nearly every video. One short read per file in a process, and one per start time in the
 * containers whose seeks land late: what is held there is the first frame such a seek gives.
 */
export async function pictureLead(video: string, fps: number, fromS = 0, tools: { ffmpeg?: string; ffprobe?: string } = {}): Promise<number> {
  const lead = await leadOf(video, tools);
  if (fromS <= 0) return wholeFrames(lead.atS, fps);
  if (!lead.restarts) return wholeFrames(lead.atS - fromS, fps);
  return wholeFrames(await landsAt(video, fromS, tools), fps);
}

/** How far back a reader starts in a container whose seeks land late: past the longest usual gap between keyframes. */
const BACK_S = 12;

/**
 * Where to seek to read the picture alone from `fromS`, and the filters (each ending in a comma;
 * none for nearly every video) that put its frames where a burn shows them, counted from there.
 */
export async function readPicture(video: string, fps: number, fromS: number, tools: { ffmpeg?: string } = {}): Promise<{ seekS: number; filters: string }> {
  const whole = await pictureLead(video, fps, 0, tools);
  const { restarts, atS } = await leadOf(video, tools);
  if (!restarts || fromS <= 0) {
    const leadS = whole ? await pictureLead(video, fps, fromS, tools) : 0;
    return { seekS: fromS, filters: leadS ? `${heldPicture(leadS, fps)},` : '' };
  }
  let seekS = Math.max(0, fromS - BACK_S);
  let leadS = seekS > 0 ? await landsAt(video, seekS, tools) : whole;
  // Not one keyframe in all that: only the start of the file is sure.
  if (seekS > 0 && leadS > fromS - seekS) [seekS, leadS] = [0, whole];
  // A lead under a frame is not held in a burn, whose picture is that much early throughout.
  else if (seekS > 0 && !whole) leadS -= atS;
  return { seekS, filters: `${heldPicture(leadS, fps)},trim=start=${(fromS - seekS).toFixed(4)},setpts=PTS-STARTPTS,` };
}

/** Added to what a scene or mask cache entry is keyed by: nothing, for nearly every video. */
export async function leadKey(video: string, fps: () => number | Promise<number>): Promise<{ picture?: number }> {
  // Asked for its rate only when there is a lead at all: it is what makes one count.
  const some = await pictureLead(video, 1000);
  const ms = some ? Math.round(await pictureLead(video, await fps()) * 1000) : 0;
  return ms ? { picture: ms } : {};
}

/**
 * ffmpeg filters that start a picture at zero and hold its first frame until `leadS`, as frames
 * at `fps`, so that whatever is drawn over it moves meanwhile. Every frame after the first keeps
 * its own time. Without a lead the picture only starts at zero.
 */
export function heldPicture(leadS: number, fps: number): string {
  const start = 'setpts=PTS-STARTPTS';
  if (!(leadS > 0)) return start;
  // The first frame itself is the last of the held ones.
  const copies = Math.max(0, Math.ceil(leadS * fps - 0.05) - 1);
  return `${start},${copies ? `tpad=start=${copies}:start_mode=clone,` : ''}` +
    `setpts='if(lte(N,${copies}),st(0,PTS)*0+N/${fps}/TB,PTS-ld(0)+${leadS.toFixed(6)}/TB)'`;
}
