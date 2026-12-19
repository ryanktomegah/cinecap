import { describe, expect, it } from 'vitest';
import { frenchSpacing, typeset } from './text.js';

describe('straight double quotes from ASR', () => {
  it('curls them in English', () => {
    expect(typeset('"Hello')).toBe('“Hello');
    expect(typeset('world".')).toBe('world”.');
  });
  it('turns them into guillemets in French', () => {
    expect(frenchSpacing(typeset('"J\'ai'))).toBe('« J’ai');
    expect(frenchSpacing(typeset('lessive."'))).toBe('lessive. »');
  });
});
