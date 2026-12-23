import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ParseOutput } from '../../src/graph/types';
import { runCli } from '../helpers/run-cli';

const dirs: string[] = [];
afterEach(() => {
    for (const dir of dirs.splice(0)) {
        rmSync(dir, { recursive: true, force: true });
    }
});

describe('inline top-level call arguments', () => {
    it.each(['ts', 'js', 'tsx'])('attributes sibling callbacks on the same line in %s', (ext) => {
        const dir = mkdtempSync(join(tmpdir(), 'kodus-inline-callback-'));
        dirs.push(dir);
        writeFileSync(
            join(dir, 'lib.ts'),
            'export function loadUser() {}\nexport function loadOther() {}\nexport function outside() {}\n',
        );
        const route = `routes.${ext}`;
        writeFileSync(
            join(dir, route),
            `import { loadUser, loadOther, outside } from './lib';\nrouter.get('/inline', () => loadUser()); router.post('/named', function handler() { loadOther(); }); outside();\nexport function ordinary() { outside(); }\n`,
        );
        const out = join(dir, 'graph.json');
        runCli(['parse', '--all', '--repo-dir', dir, '--out', out]);
        const graph = JSON.parse(readFileSync(out, 'utf-8')) as ParseOutput;
        const calls = graph.edges.filter((e) => e.kind === 'CALLS');
        const first = calls.find((e) => e.target_qualified === 'lib.ts::loadUser');
        const second = calls.find((e) => e.target_qualified === 'lib.ts::loadOther');
        expect(first).toBeDefined();
        expect(second).toBeDefined();
        expect(first!.source_qualified).not.toBe(second!.source_qualified);
        for (const edge of [first!, second!]) {
            expect(graph.nodes.some((n) => n.qualified_name === edge.source_qualified && n.file_path === route)).toBe(
                true,
            );
        }
        expect(calls.filter((e) => e.target_qualified === 'lib.ts::outside').map((e) => e.source_qualified)).toEqual([
            `${route}::ordinary`,
        ]);
    });
    it('preserves named nested functions and matches a fresh parse after editing a callback', () => {
        const dir = mkdtempSync(join(tmpdir(), 'kodus-inline-callback-'));
        dirs.push(dir);
        writeFileSync(join(dir, 'lib.ts'), 'export function loadUser() {}\nexport function loadOther() {}\n');
        const route = join(dir, 'routes.ts');
        const initial = [
            "import { loadUser, loadOther } from './lib';",
            "router.get('/inline', () => {",
            '  const named = () => loadOther();',
            '  loadUser();',
            '  named();',
            '});',
        ].join('\n');
        writeFileSync(route, initial);
        const out = join(dir, 'graph.json');
        const fresh = join(dir, 'fresh.json');
        runCli(['parse', '--all', '--repo-dir', dir, '--out', out]);
        const read = (path: string) => JSON.parse(readFileSync(path, 'utf-8')) as ParseOutput;
        const before = read(out);
        expect(
            before.edges
                .filter((e) => e.kind === 'CALLS' && e.target_qualified === 'lib.ts::loadOther')
                .map((e) => e.source_qualified),
        ).toEqual(['routes.ts::named']);
        expect(
            before.edges.some(
                (e) =>
                    e.kind === 'CALLS' &&
                    e.target_qualified === 'lib.ts::loadUser' &&
                    e.source_qualified !== 'routes.ts::named',
            ),
        ).toBe(true);
        writeFileSync(route, initial.replace('  loadUser();', '  loadOther();'));
        runCli(['update', '--repo-dir', dir, '--graph', out, '--out', out]);
        runCli(['parse', '--all', '--repo-dir', dir, '--out', fresh]);
        const snapshot = (path: string) => {
            const graph = read(path);
            return {
                nodes: graph.nodes.map((n) => n.qualified_name).sort(),
                calls: graph.edges
                    .filter((e) => e.kind === 'CALLS')
                    .map((e) => `${e.source_qualified} > ${e.target_qualified} @${e.line}`)
                    .sort(),
            };
        };
        expect(snapshot(out)).toEqual(snapshot(fresh));
    });
});
