import { describe, expect, it } from 'vitest';
import { parseRate, videoInfoFromProbe } from './probe.js';

describe('parseRate', () => {
  it('parses rationals and rejects 0/0', () => {
    expect(parseRate('30000/1001')).toBeCloseTo(29.97, 2);
    expect(parseRate('25/1')).toBe(25);
    expect(parseRate('0/0')).toBeNull();
    expect(parseRate(undefined)).toBeNull();
  });
});

describe('videoInfoFromProbe', () => {
  const base = { codec_type: 'video', width: 1920, height: 1080, avg_frame_rate: '30/1' };

  it('swaps width/height for display-matrix rotation -90', () => {
    const v = videoInfoFromProbe('a.mov', {
      streams: [{ ...base, side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90 }] }],
      format: { duration: '12.5' },
    });
    expect([v.width, v.height]).toEqual([1080, 1920]);
    expect(v.durationMs).toBe(12500);
    expect(v.hasAudio).toBe(false);
  });

  it('honours the legacy rotate tag and keeps size for 180', () => {
    expect(videoInfoFromProbe('a', { streams: [{ ...base, tags: { rotate: '90' } }] }).width).toBe(1080);
    expect(videoInfoFromProbe('a', { streams: [{ ...base, tags: { rotate: '180' } }] }).width).toBe(1920);
  });

  it('falls back to r_frame_rate when avg is 0/0, detects audio, skips cover art', () => {
    const v = videoInfoFromProbe('a', {
      streams: [
        { codec_type: 'video', width: 300, height: 300, disposition: { attached_pic: 1 } },
        { ...base, avg_frame_rate: '0/0', r_frame_rate: '24000/1001', duration: '3.0' },
        { codec_type: 'audio' },
      ],
    });
    expect(v.width).toBe(1920);
    expect(v.fps).toBeCloseTo(23.976, 3);
    expect(v.durationMs).toBe(3000);
    expect(v.hasAudio).toBe(true);
  });

  it('throws without a video stream', () => {
    expect(() => videoInfoFromProbe('a', { streams: [{ codec_type: 'audio' }] })).toThrow(/No video stream/);
  });
});
