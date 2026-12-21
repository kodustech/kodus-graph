import { describe, expect, it } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { computeBlastRadius } from '../../src/analysis/blast-radius';
import { buildContextV2 } from '../../src/analysis/context-builder';
import { executeParse } from '../../src/commands/parse';
import type { GraphData } from '../../src/graph/types';

// Import to trigger language registration.
import '../../src/parser/languages';

/**
 * A service gets its repository injected by interface, the way NestJS, Spring
 * and Angular code does. The call `this.repo.find()` resolves to `IRepo.find`
 * (the declared type, which has no node), so before dispatch a change to
 * `Repo.find` showed no callers and no blast radius, and `Service.run` showed a
 * callee with no implementation to read.
 */
async function parseFixture(): Promise<GraphData> {
    const tmp = mkdtempSync(join(tmpdir(), 'kodus-graph-dispatch-'));
    try {
        writeFileSync(join(tmp, 'contracts.ts'), 'export interface IRepo {\n    find(id: string): string;\n}\n');
        writeFileSync(
            join(tmp, 'repo.ts'),
            [
                "import { IRepo } from './contracts';",
                'export class Repo implements IRepo {',
                '    find(id: string): string {',
                '        return id.trim();',
                '    }',
                '}',
            ].join('\n'),
        );
        writeFileSync(
            join(tmp, 'service.ts'),
            [
                "import { IRepo } from './contracts';",
                'export class Service {',
                '    constructor(private readonly repo: IRepo) {}',
                '    run(id: string): string {',
                '        return this.repo.find(id);',
                '    }',
                '}',
            ].join('\n'),
        );
        const outPath = join(tmp, 'graph.json');
        await executeParse({ repoDir: tmp, all: true, out: outPath });
        return JSON.parse(readFileSync(outPath, 'utf-8'));
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}

const context = (graph: GraphData, changedFile: string) =>
    buildContextV2({
        mergedGraph: graph,
        oldGraph: { nodes: graph.nodes.filter((n) => n.file_path !== changedFile), edges: [] },
        changedFiles: [changedFile],
        minConfidence: 0.5,
        maxDepth: 3,
    });

describe('method dispatch through implements', () => {
    it('gives an implementation the callers of the interface member it implements', async () => {
        const graph = await parseFixture();
        const find = context(graph, 'repo.ts').analysis.changed_functions.find((f) => f.name.endsWith('find'));

        expect(find?.callers.map((c) => c.qualified_name)).toContain('service.ts::Service.run');
    });

    it('lists the implementation as a callee of code that calls the interface', async () => {
        const graph = await parseFixture();
        const run = context(graph, 'service.ts').analysis.changed_functions.find((f) => f.name.endsWith('run'));

        expect(run?.callees.map((c) => c.qualified_name)).toContain('repo.ts::Repo.find');
    });

    it('reaches interface callers in the blast radius of an implementation', async () => {
        const graph = await parseFixture();
        const radius = computeBlastRadius(graph, ['repo.ts::Repo.find']);
        const reached = Object.values(radius.by_depth)
            .flat()
            .map((e) => e.qualified_name);

        expect(reached).toContain('service.ts::Service.run');
    });
});
