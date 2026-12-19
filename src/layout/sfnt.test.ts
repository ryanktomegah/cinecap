import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fontsDir } from './fonts.js';
import { readSfnt } from './sfnt.js';

describe('readSfnt', () => {
  const read = (rel: string) => readSfnt(readFileSync(join(fontsDir(), rel)));

  it('reads family, weight range and italic flag of variable fonts', () => {
    expect(read('Montserrat/Montserrat-Variable.ttf')).toEqual({ family: 'Montserrat', weight: 100, italic: false, weightRange: [100, 900] });
    expect(read('PlayfairDisplay/PlayfairDisplay-Italic-Variable.ttf')).toMatchObject({ family: 'Playfair Display', italic: true, weightRange: [400, 900] });
  });

  it('reads the typographic family of static faces', () => {
    expect(read('Poppins/Poppins-Black.ttf')).toEqual({ family: 'Poppins', weight: 900, italic: false, weightRange: null });
    expect(read('BebasNeue/BebasNeue-Regular.ttf').family).toBe('Bebas Neue');
  });

  it('rejects non-font data', () => {
    expect(() => readSfnt(Buffer.from('not a font at all, just text'))).toThrow();
  });
});
