import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { execFileSync } from 'child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { buildContextV2 } from '../../src/analysis/context-builder';
import { parseDiffHunks } from '../../src/analysis/diff-lines';
import { executeParse } from '../../src/commands/parse';
import type { GraphData } from '../../src/graph/types';
import { runCli } from '../helpers/run-cli';

// Import to trigger language registration.
import '../../src/parser/languages';

/**
 * Which functions `context --diff` reports as changed, from a real `git diff`
 * (3 context lines, like provider patches) of `before` → `after`.
 *
 * Both diff placements are tried: git's default (indent heuristic) and plain
 * Myers, which slides an added block onto identical neighbouring lines the way
 * some providers do. The answer must not depend on it.
 */
let tmp: string;
let caseNo = 0;

beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'kodus-graph-changed-lines-'));
});

afterAll(() => {
    rmSync(tmp, { recursive: true, force: true });
});

function git(dir: string, args: string[]): string {
    return execFileSync('git', ['-c', 'user.email=t@example.com', '-c', 'user.name=t', ...args], {
        cwd: dir,
        encoding: 'utf-8',
    });
}

async function changedFunctions(file: string, before: string, after: string): Promise<string[][]> {
    const dir = join(tmp, `case-${caseNo++}`);
    execFileSync('mkdir', ['-p', dir]);
    git(dir, ['init', '-q']);
    writeFileSync(join(dir, file), before);
    git(dir, ['add', '.']);
    git(dir, ['commit', '-q', '-m', 'before']);
    writeFileSync(join(dir, file), after);

    const out = join(dir, '.graph.json');
    await executeParse({ repoDir: dir, all: true, out, files: [file] });
    const graph: GraphData = JSON.parse(readFileSync(out, 'utf-8'));

    const results: string[][] = [];
    for (const flags of [[], ['--no-indent-heuristic']]) {
        const diff = git(dir, ['diff', '-U3', ...flags]);
        const diffHunks = parseDiffHunks(diff);
        // Baseline built from HEAD, as `context --graph` gets it: both the
        // structural diff and the hunk filter see the changed file.
        for (const oldGraph of [graph, { nodes: graph.nodes.filter((n) => n.file_path !== file), edges: [] }]) {
            const result = buildContextV2({
                mergedGraph: graph,
                oldGraph,
                changedFiles: [file],
                minConfidence: 0.5,
                maxDepth: 1,
                diffHunks,
            });
            results.push(result.analysis.changed_functions.map((f) => f.qualified_name.split(/::|\./).pop()!).sort());
        }
    }
    return results;
}

async function expectChanged(file: string, before: string, after: string, expected: string[]): Promise<void> {
    const results = await changedFunctions(file, before, after);
    for (const r of results) {
        expect(r).toEqual([...expected].sort());
    }
}

const TS_CTRL = `export class Ctrl {
    /** Handles one. */
    @UseGuards(AuthGuard)
    @Post()
    handle(a: number) {
        const x = a + 1;
        return x;
    }

    @Component({
        selector: 'x',
    })
    bulk(b: number) {
        return b;
    }
}
`;

// `handle` ends two lines above `bulk`: an edit to its last statement puts
// `bulk`'s signature inside the hunk's three context lines.
const TS_PLAIN = `export class Ctrl {
    handle(a: number) {
        const x = a + 1;
        return x;
    }

    bulk(b: number) {
        return b;
    }
}
`;

describe('context --diff: only changed lines mark a function changed', () => {
    it('does not mark a neighbour that only sits in the hunk context', async () => {
        await expectChanged('ctrl.ts', TS_PLAIN, TS_PLAIN.replace('return x;', 'return x * 2;'), ['handle']);
        await expectChanged('ctrl.ts', TS_PLAIN, TS_PLAIN.replace('return b;', 'return b * 2;'), ['bulk']);
        await expectChanged('ctrl.ts', TS_CTRL, TS_CTRL.replace('return x;', 'return x * 2;'), ['handle']);
        await expectChanged('ctrl.ts', TS_CTRL, TS_CTRL.replace('return b;', 'return b * 2;'), ['bulk']);
    });

    it('counts a decorator added, removed or edited (TS)', async () => {
        const added = TS_CTRL.replace('    @Post()\n', '    @Post()\n    @HttpCode(204)\n');
        await expectChanged('ctrl.ts', TS_CTRL, added, ['handle']);
        await expectChanged('ctrl.ts', TS_CTRL, TS_CTRL.replace('    @UseGuards(AuthGuard)\n', ''), ['handle']);
        await expectChanged('ctrl.ts', TS_CTRL, TS_CTRL.replace('@Post()', "@Post('x')"), ['handle']);
    });

    it('counts a change inside multi-line decorator arguments', async () => {
        await expectChanged('ctrl.ts', TS_CTRL, TS_CTRL.replace("selector: 'x'", "selector: 'y'"), ['bulk']);
    });

    it('counts a JSDoc-only change, and a decorator on the signature line', async () => {
        await expectChanged('ctrl.ts', TS_CTRL, TS_CTRL.replace('Handles one.', 'Handles one item.'), ['handle']);
        const sameLine = TS_CTRL.replace(
            "    @Component({\n        selector: 'x',\n    })\n    bulk",
            '    @Get() bulk',
        );
        await expectChanged('ctrl.ts', sameLine, sameLine.replace('@Get() bulk', "@Get('all') bulk"), ['bulk']);
    });

    it('does not mark a method below a field whose same-line decorator changed', async () => {
        const src = `export class Cmp {
    @Input() name: string;
    render() {
        return this.name;
    }
}
`;
        await expectChanged('cmp.ts', src, src.replace('@Input() name', "@Input('n') name"), []);
        await expectChanged('cmp.ts', src, src.replace('    @Input() name: string;\n', ''), []);
    });

    it('does not mark the lower method when a decorated method is added right above it', async () => {
        const before = `export class C {
    @Get()
    b() {
        return 2;
    }
}
`;
        const after = `export class C {
    @Get()
    a() {
        return 1;
    }

    @Get()
    b() {
        return 2;
    }
}
`;
        await expectChanged('c.ts', before, after, ['a']);
    });

    it('does not mark the neighbours of a deleted method', async () => {
        const before = `export class C {
    a() {
        return 1;
    }

    @Get()
    b() {
        return 2;
    }

    c() {
        return 3;
    }
}
`;
        const after = before.replace('    @Get()\n    b() {\n        return 2;\n    }\n\n', '');
        const results = await changedFunctions('c.ts', before, after);
        for (const r of results) {
            expect(r).not.toContain('a');
            expect(r).not.toContain('c');
        }
    });

    it('does not mark the method above an adjacent deleted method', async () => {
        const ts = `export class C {
    a() {
        return 1;
    }
    b() {
        return 2;
    }
}
`;
        await expectChanged('c.ts', ts, ts.replace('    b() {\n        return 2;\n    }\n', ''), []);
        const py = `class C:
    def a(self):
        return 1
    def b(self):
        return 2
`;
        await expectChanged('c.py', py, py.replace('    def b(self):\n        return 2\n', ''), []);
    });

    it('counts Python decorators and comments, and a removed last statement', async () => {
        const src = `class View:
    # Lists items.
    @login_required
    @cache(
        ttl=3,
    )
    def handle(self):
        x = 1
        return x

    def other(self):
        return 2
`;
        await expectChanged('view.py', src, src.replace('    @login_required\n', ''), ['handle']);
        await expectChanged('view.py', src, src.replace('ttl=3', 'ttl=5'), ['handle']);
        await expectChanged('view.py', src, src.replace('@login_required', '@login_required\n    @csrf_exempt'), [
            'handle',
        ]);
        await expectChanged('view.py', src, src.replace('Lists items.', 'Lists all items.'), ['handle']);
        await expectChanged('view.py', src, src.replace('        return x\n', ''), ['handle']);
        await expectChanged('view.py', src, src.replace('return 2', 'return 3'), ['other']);
    });

    it('counts Java annotations, not a same-line annotated field above', async () => {
        const src = `public class Svc {
    @Autowired private Repo repo;
    /** Saves. */
    @Transactional
    public void save() {
        repo.save();
    }
}
`;
        await expectChanged('Svc.java', src, src.replace('    @Transactional\n', ''), ['save']);
        await expectChanged('Svc.java', src, src.replace('@Transactional', '@Transactional(readOnly = true)'), [
            'save',
        ]);
        await expectChanged('Svc.java', src, src.replace('Saves.', 'Saves it.'), ['save']);
        await expectChanged('Svc.java', src, src.replace('private Repo repo', 'private Repo repository'), []);
    });

    it('counts Rust attributes and doc comments', async () => {
        const src = `/// Adds.
#[inline]
pub fn add(a: i32) -> i32 {
    a + 1
}

pub fn sub(a: i32) -> i32 {
    a - 1
}
`;
        await expectChanged('lib.rs', src, src.replace('#[inline]\n', ''), ['add']);
        await expectChanged('lib.rs', src, src.replace('#[inline]', '#[inline(always)]'), ['add']);
        await expectChanged('lib.rs', src, src.replace('#[inline]', '#[inline]\n#[must_use]'), ['add']);
        await expectChanged('lib.rs', src, src.replace('Adds.', 'Adds one.'), ['add']);
    });

    it('counts Go doc comments and Elixir @doc / @spec', async () => {
        const go = `package a

// Add adds.
func Add(a int) int {
	return a + 1
}

func Sub(a int) int {
	return a - 1
}
`;
        await expectChanged('a.go', go, go.replace('Add adds.', 'Add adds one.'), ['Add']);
        const ex = `defmodule M do
  @doc "Adds."
  @spec add(integer) :: integer
  def add(a) do
    a + 1
  end
end
`;
        await expectChanged('m.ex', ex, ex.replace('@spec add(integer)', '@spec add(number)'), ['add']);
    });
});

describe('context CLI --diff', () => {
    it('reports only the edited function, not the neighbour in the hunk context', () => {
        const dir = join(tmp, 'cli');
        execFileSync('mkdir', ['-p', dir]);
        git(dir, ['init', '-q']);
        writeFileSync(join(dir, 'ctrl.ts'), TS_PLAIN);
        git(dir, ['add', '.']);
        git(dir, ['commit', '-q', '-m', 'before']);
        writeFileSync(join(dir, 'ctrl.ts'), TS_PLAIN.replace('return x;', 'return x * 2;'));
        writeFileSync(join(dir, 'pr.diff'), git(dir, ['diff', '-U3']));
        const out = runCli(
            ['context', '--repo-dir', dir, '--files', 'ctrl.ts', '--diff', join(dir, 'pr.diff'), '--out', '-'],
            { capture: true },
        );
        const changed = JSON.parse(out).analysis.changed_functions.map((f: { qualified_name: string }) =>
            f.qualified_name.split(/::|\./).pop(),
        );
        expect(changed).toEqual(['handle']);
    });
});
