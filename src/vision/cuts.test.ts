import { describe, expect, it } from 'vitest';
import { filterCuts, parseShowinfo } from './cuts.js';

describe('parseShowinfo', () => {
  it('extracts pts_time in ms', () => {
    const log = [
      '[Parsed_showinfo_2 @ 0x6000] config in time_base: 1/15360, frame_rate: 30/1',
      '[Parsed_showinfo_2 @ 0x6000] n:   0 pts:  15360 pts_time:1       duration:    512 fmt:yuv420p',
      '[Parsed_showinfo_2 @ 0x6000] n:   1 pts:  64000 pts_time:4.16667 duration:    512 fmt:yuv420p',
      'frame=  750 fps=0.0 q=-0.0 Lsize=N/A',
    ].join('\n');
    expect(parseShowinfo(log)).toEqual([1000, 4167]);
  });
});

describe('filterCuts', () => {
  it('drops bursts closer than the minimum shot length and cuts near the ends', () => {
    expect(filterCuts([300, 2000, 2100, 2400, 5000, 9800], 10000, 1000)).toEqual([2000, 5000]);
  });
});
