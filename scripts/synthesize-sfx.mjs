// Regenerate Cinecap's original cues offline with Node and FFmpeg. No sampled audio.
// Mechanical contacts stay centred. Only the air and the early reflections spread.
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const sr = 48000;
const tau = Math.PI * 2;
const { exp, sin, tanh } = Math;
function render(name, duration, arrange) {
  const frames = Math.round(sr * duration);
  const pcm = new Float32Array(2 * frames);
  let seed = 721;
  const noise = () => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 2147483648) - 1;
  function layer(start, length, sample) {
    const offset = Math.round(start * sr);
    for (let i = 0; i < length * sr && i + offset < frames; i++) {
      const t = i / sr;
      const [mid, side = 0] = sample(t);
      const j = (offset + i) * 2;
      pcm[j] += mid + side;
      pcm[j + 1] += mid - side;
    }
  }
  // Resonating key cap, short contact chatter, then the lighter return.
  function tap(start, pitch = 1, gain = 1) {
    for (const [delay, scale] of [[0, 1], [0.006, 0.48], [0.037, 0.23]]) {
      let low = 0;
      layer(start + delay, 0.085, (t) => {
        low += 0.45 * (noise() - low);
        const phase = tau * t * pitch * (1 + delay * 5);
        const shell = sin(phase * 520) + 0.58 * sin(phase * 917) + 0.23 * sin(phase * 2321);
        return [gain * scale * (0.34 * shell * exp(-175 * t) + low * exp(-270 * t))];
      });
    }
  }
  // Filtered rushing air, moving up in frequency towards the contact.
  function sweep(start, rise, fall, gain) {
    let body = 0, air = 0, width = 0;
    layer(start, rise + 6 * fall, (t) => {
      const env = t < rise ? (t / rise) ** 2 : exp(-(t - rise) / fall);
      const k = 0.018 + 0.075 * env;
      body += k * (noise() - body);
      width += k * (noise() - width);
      air += 0.45 * (noise() - air);
      return [gain * env * (body + 0.12 * air), gain * env * 0.55 * width];
    });
  }
  // A short pitch drop settles into a bass pulse with audible upper harmonics.
  function impact(start, hz, decay) {
    layer(start, 5 * decay, (t) => {
      const phase = tau * (hz * t + 3.3 * (1 - exp(-t * 42)));
      const body = sin(phase) + 0.46 * sin(2 * phase) + 0.24 * sin(3.02 * phase);
      return [0.56 * tanh(body * 1.4) * exp(-t / decay) * (1 - exp(-t * 320))];
    });
    tap(start, 0.76, 0.85);
  }
  // Inharmonic partials and independent decay times for bowed or struck glass.
  function glass(start, frequency, gain, rise, decay) {
    for (const [i, ratio] of [1, 1.501, 2.006, 3.93, 5.17].entries()) {
      const hz = frequency * ratio;
      const release = decay / (1 + i * 0.5);
      layer(start, rise + release * 6, (t) => {
        const env = t < rise ? (t / rise) ** 2 : exp((rise - t) / release);
        const level = gain * env / (1 + i);
        return [level * sin(tau * t * hz), level * 0.32 * sin(tau * t * (hz + i + 1))];
      });
    }
  }
  function spool(start, count, interval) {
    let at = start;
    for (let i = 0; i < count; i++) {
      const x = i / count;
      tap(at, 0.65 + x, 0.12 + x * 0.5);
      at += interval * (1 - x * 0.78);
    }
    return at + 0.06;
  }
  arrange({ tap, sweep, impact, glass, spool });
  for (let i = 0; i < pcm.length; i++) {
    const reflection = (pcm[i - 1632] || 0) * 0.12 + (pcm[i - 2834] || 0) * 0.07;
    pcm[i] = 0.85 * tanh((pcm[i] + reflection) * 1.5) * Math.min(1, (pcm.length - i) / 1200);
  }
  const out = fileURLToPath(new URL('../assets/sfx/' + name + '.flac', import.meta.url));
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(sr), '-ac', '2',
    '-i', '-', '-c:a', 'flac', '-sample_fmt', 's16', out], { input: pcm });
}
render('open', 2.1, ({ sweep, impact }) => {
  sweep(0, 0.48, 0.23, 1.8);
  impact(0.49, 68, 0.32);
});
render('close', 0.86, ({ sweep, impact }) => {
  sweep(0, 0.37, 0.075, 1.65);
  impact(0.38, 58, 0.095);
});
render('hit', 1.4, ({ sweep, impact }) => {
  sweep(0, 0.14, 0.08, 1.6);
  impact(0.15, 76, 0.23);
});
render('whoosh', 0.59, ({ sweep }) => sweep(0, 0.17, 0.067, 2));
render('glitch', 0.34, ({ sweep, tap }) => {
  sweep(0, 0.065, 0.045, 1.5);
  [0.06, 0.09, 0.112, 0.161].forEach((t, i) => tap(t, 1.45 - i * 0.22, 1 - i * 0.16));
});
render('pop', 0.2, ({ tap }) => tap(0.012, 0.61));
render('text', 0.16, ({ tap }) => tap(0.012, 1.18));
render('type', 0.31, ({ tap }) => { tap(0.012); tap(0.106, 1.24, 0.65); });
render('type.2', 0.36, ({ tap }) => { tap(0.012, 0.9); tap(0.088, 1.16, 0.5); tap(0.19, 1.02, 0.72); });

// Openings have different rhythms and envelopes, including entries with no impact.
render('open.air', 2.45, ({ glass, sweep }) => {
  sweep(0, 0.71, 0.39, 1.2);
  glass(0.19, 196, 0.105, 0.56, 0.56);
  glass(0.55, 293.66, 0.056, 0.33, 0.36);
});
render('open.hush', 2.23, ({ glass, sweep, tap }) => {
  glass(0, 164.8, 0.11, 0.84, 0.052);
  sweep(0, 0.85, 0.045, 0.87);
  tap(1.12, 0.74, 0.9);
  glass(1.12, 329.6, 0.05, 0.004, 0.28);
});
render('open.pulse', 2.42, ({ impact, sweep }) => {
  impact(0.03, 104, 0.084);
  impact(0.257, 76, 0.061);
  sweep(0.27, 0.54, 0.25, 1.22);
  impact(0.82, 64, 0.29);
});
render('open.swell', 2.95, ({ sweep, glass, impact }) => {
  glass(0.01, 110, 0.14, 1.16, 0.53);
  glass(0.42, 164.8, 0.11, 0.78, 0.49);
  sweep(0, 1.18, 0.28, 1.72);
  impact(1.23, 55, 0.4);
});
render('open.ratchet', 1.74, ({ spool, tap, sweep }) => {
  const end = spool(0, 10, 0.158);
  sweep(0.4, end - 0.4, 0.047, 0.75);
  tap(end, 0.45, 1.7);
  tap(end + 0.04, 1.28);
});
render('open.machine', 1.98, ({ tap, sweep, impact, spool }) => {
  tap(0.01, 0.59);
  const end = spool(0.22, 15, 0.092);
  sweep(0.04, end - 0.04, 0.044, 0.78);
  impact(end, 94, 0.145);
});
render('open.twice', 1.4, ({ tap, sweep, glass }) => {
  tap(0.025, 0.55);
  sweep(0.08, 0.27, 0.077, 0.66);
  tap(0.38, 0.99, 1.4);
  glass(0.375, 220, 0.14, 0.01, 0.2);
});
render('open.stomp', 0.95, ({ tap, impact }) => {
  impact(0.03, 83, 0.14);
  tap(0.034, 0.57, 1.3);
  tap(0.061, 1.07, 0.57);
});
render('close.ring', 1.5, ({ glass, sweep }) => {
  glass(0, 146.83, 0.18, 0.53, 0.3);
  sweep(0, 0.51, 0.089, 0.86);
});
render('close.shut', 0.35, ({ tap, sweep }) => {
  sweep(0, 0.136, 0.017, 0.62);
  tap(0.14, 0.69, 1.36);
  tap(0.18, 0.46, 1.17);
});
// Phrase turns, statistics and unresolved questions.
render('lift', 1.21, ({ sweep, glass }) => {
  sweep(0, 0.32, 0.185, 1.25);
  glass(0, 293.66, 0.063, 0.35, 0.23);
});
render('resolve', 1.02, ({ tap, glass }) => {
  tap(0.028, 0.55);
  glass(0.017, 130.81, 0.19, 0.016, 0.17);
});
render('count', 0.37, ({ tap }) => {
  tap(0.025, 0.71);
  tap(0.12, 0.93, 0.71);
  tap(0.189, 1.37, 0.39);
});
render('suspend', 1.34, ({ sweep, glass }) => {
  glass(0.04, 246.94, 0.087, 0.46, 0.21);
  sweep(0, 0.47, 0.08, 0.8);
});
render('text.paper', 0.24, ({ sweep, tap }) => {
  sweep(0, 0.038, 0.033, 0.94);
  tap(0.046, 0.67, 0.33);
});
render('text.felt', 0.21, ({ tap, glass }) => {
  tap(0.026, 0.58, 0.72);
  glass(0.024, 196, 0.15, 0.004, 0.033);
});
render('type.reel', 0.35, ({ spool }) => spool(0.012, 4, 0.06));
render('hit.snap', 0.8, ({ tap, impact }) => {
  tap(0.017, 1.15);
  tap(0.045, 0.71, 1.2);
  impact(0.05, 91, 0.11);
});
render('glitch.reverse', 0.52, ({ sweep, spool }) => {
  spool(0.01, 6, 0.068);
  sweep(0, 0.28, 0.019, 1.36);
});
render('whoosh.soft', 0.79, ({ sweep }) => sweep(0, 0.35, 0.14, 1.21));
render('resolve.felt', 1.26, ({ glass, sweep }) => {
  sweep(0, 0.082, 0.045, 0.77);
  glass(0.072, 174.61, 0.14, 0.028, 0.25);
});
render('lift.roll', 1.05, ({ spool, sweep, tap }) => {
  const end = spool(0, 6, 0.098);
  sweep(0, end, 0.098, 1.1);
  tap(end, 0.69, 0.8);
});
render('open.bloom', 1.65, ({ glass, sweep }) => {
  sweep(0, 0.22, 0.12, 0.72);
  glass(0.106, 130.81, 0.19, 0.15, 0.31);
  glass(0.207, 196, 0.085, 0.13, 0.29);
});
