import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ico = readFileSync(join(import.meta.dirname, '..', 'app', 'favicon.ico'));

describe('favicon', () => {
  it('is a real 32 by 32 icon, so /favicon.ico never falls through to an HTML page', () => {
    // ICONDIR: reserved 0, type 1 (icon), one image.
    expect([...ico.subarray(0, 6)]).toEqual([0, 0, 1, 0, 1, 0]);
    // ICONDIRENTRY: 32 by 32, image data at offset 22 for the stated length.
    expect([ico[6], ico[7]]).toEqual([32, 32]);
    const size = ico.readUInt32LE(14);
    const offset = ico.readUInt32LE(18);
    expect(offset).toBe(22);
    expect(offset + size).toBe(ico.length);
    // The image is a PNG whose header says 32 by 32.
    const png = ico.subarray(offset);
    expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(png.subarray(12, 16).toString('latin1')).toBe('IHDR');
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([32, 32]);
  });
});
