import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { parseBatch } from '../../src/parser/batch';

const FILE_COUNT = 130;

describe('parseBatch pipeline', () => {
    let dir: string;
    let files: string[];

    beforeAll(() => {
        dir = mkdtempSync(join(tmpdir(), 'kg-pipeline-'));
        mkdirSync(join(dir, 'src'));
        files = [];
        for (let i = 0; i < FILE_COUNT; i++) {
            const file = join(dir, 'src', `mod${String(i).padStart(3, '0')}.ts`);
            writeFileSync(file, `export function fn${i}(): number {\n    return ${i};\n}\n`);
            files.push(file);
        }
    });

    afterAll(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    it('processes every file exactly once, in input order', async () => {
        const result = await parseBatch(files, dir);
        const names = result.functions.map((f) => f.name);
        expect(names).toEqual(files.map((_, i) => `fn${i}`));
        expect(result.parseErrors).toBe(0);
        expect(result.extractErrors).toBe(0);
    });

    it('keeps every file when the memory cap forces the batch to shrink mid-run', async () => {
        // A 1 MB cap is always exceeded, so the batch size halves from 50 down
        // to 1 while the next batch is already parsing.
        const result = await parseBatch(files, dir, { maxMemoryMB: 1 });
        const names = result.functions.map((f) => f.name);
        expect(names).toEqual(files.map((_, i) => `fn${i}`));
    });

    it('returns the same graph whether or not the cap is tight', async () => {
        const loose = await parseBatch(files, dir, { maxMemoryMB: 4096 });
        const tight = await parseBatch(files, dir, { maxMemoryMB: 1 });
        expect(tight.functions).toEqual(loose.functions);
    });

    it('handles an empty file list', async () => {
        const result = await parseBatch([], dir);
        expect(result.functions).toEqual([]);
    });
});
