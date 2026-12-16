import { describe, expect, it } from 'bun:test';
import { Lang, parseAsync } from '@ast-grep/napi';
import type { ExportRules } from '../../src/languages/shared';
import { extractDecorators, extractThrows, hasTestAnnotation, isAsync, isExported } from '../../src/languages/shared';
// Registers the dynamic ast-grep languages. Without it this file only passes when another one ran first.
import '../../src/parser/languages';

describe('isExported', () => {
    it('should detect export keyword via parent node', async () => {
        const source = `export function hello() {}`;
        const root = await parseAsync(Lang.TypeScript, source);
        const funcNode = root.root().findAll({ rule: { kind: 'function_declaration' } })[0];
        expect(funcNode).toBeTruthy();

        const rules: ExportRules = {
            exportKeywords: ['export_statement', 'export'],
        };
        expect(isExported('hello', funcNode, rules)).toBe(true);
    });

    it('should return false when not exported', async () => {
        const source = `function hello() {}`;
        const root = await parseAsync(Lang.TypeScript, source);
        const funcNode = root.root().findAll({ rule: { kind: 'function_declaration' } })[0];
        expect(funcNode).toBeTruthy();

        const rules: ExportRules = {
            exportKeywords: ['export_statement', 'export'],
        };
        expect(isExported('hello', funcNode, rules)).toBe(false);
    });

    it('should detect export via modifier keywords', async () => {
        const source = `public class Foo {}`;
        const root = await parseAsync('java', source);
        const classNode = root.root().findAll({ rule: { kind: 'class_declaration' } })[0];
        expect(classNode).toBeTruthy();

        const rules: ExportRules = {
            modifierKeywords: ['public'],
        };
        expect(isExported('Foo', classNode, rules)).toBe(true);
    });

    it('should detect export via custom check', async () => {
        const source = `function Hello() {}`;
        const root = await parseAsync(Lang.TypeScript, source);
        const funcNode = root.root().findAll({ rule: { kind: 'function_declaration' } })[0];
        expect(funcNode).toBeTruthy();

        const rules: ExportRules = {
            customCheck: (name) => name[0] === name[0].toUpperCase(),
        };
        expect(isExported('Hello', funcNode, rules)).toBe(true);
        expect(isExported('hello', funcNode, rules)).toBe(false);
    });
});

describe('isAsync', () => {
    it('should detect async keyword on a function', async () => {
        const source = `async function fetchData() {}`;
        const root = await parseAsync(Lang.TypeScript, source);
        const funcNode = root.root().findAll({ rule: { kind: 'function_declaration' } })[0];
        expect(funcNode).toBeTruthy();

        expect(isAsync(funcNode)).toBe(true);
    });

    it('should return false for sync functions', async () => {
        const source = `function syncData() {}`;
        const root = await parseAsync(Lang.TypeScript, source);
        const funcNode = root.root().findAll({ rule: { kind: 'function_declaration' } })[0];
        expect(funcNode).toBeTruthy();

        expect(isAsync(funcNode)).toBe(false);
    });
});

describe('extractDecorators', () => {
    it('should find decorator siblings in TypeScript', async () => {
        const source = `
class Foo {
    @Get('/')
    handleRequest() {}
}`;
        const root = await parseAsync(Lang.TypeScript, source);
        const methods = root.root().findAll({ rule: { kind: 'method_definition' } });
        expect(methods.length).toBeGreaterThan(0);

        const decorators = extractDecorators(methods[0], ['decorator']);
        expect(decorators.length).toBeGreaterThan(0);
        expect(decorators[0]).toContain('@Get');
    });

    it('should return empty array when no decorators', async () => {
        const source = `
class Foo {
    handleRequest() {}
}`;
        const root = await parseAsync(Lang.TypeScript, source);
        const methods = root.root().findAll({ rule: { kind: 'method_definition' } });
        expect(methods.length).toBeGreaterThan(0);

        const decorators = extractDecorators(methods[0], ['decorator']);
        expect(decorators).toEqual([]);
    });

    it('should return empty array when decorator kinds list is empty', async () => {
        const source = `
class Foo {
    @Get('/')
    handleRequest() {}
}`;
        const root = await parseAsync(Lang.TypeScript, source);
        const methods = root.root().findAll({ rule: { kind: 'method_definition' } });
        expect(methods.length).toBeGreaterThan(0);

        const decorators = extractDecorators(methods[0], []);
        expect(decorators).toEqual([]);
    });

    it('should collect stacked attributes across a comment and stop at the previous declaration', async () => {
        const source = `
impl Foo {
    #[inline]
    fn first(&self) {}

    #[must_use]
    // why this one is cold
    #[cold]
    fn second(&self) {}
}`;
        const root = await parseAsync('rust', source);
        const fns = root.root().findAll({ rule: { kind: 'function_item' } });
        expect(fns.length).toBe(2);

        expect(extractDecorators(fns[0], ['attribute_item'])).toEqual(['#[inline]']);
        expect(extractDecorators(fns[1], ['attribute_item'])).toEqual(['#[cold]', '#[must_use]']);
    });
});

describe('hasTestAnnotation', () => {
    it('should detect an annotation directly above the function', async () => {
        const source = `
#[test]
fn checks_it() {}

fn helper() {}
`;
        const root = await parseAsync('rust', source);
        const fns = root.root().findAll({ rule: { kind: 'function_item' } });
        expect(fns.length).toBe(2);

        expect(hasTestAnnotation(fns[0], 'attribute_item', ['test'])).toBe(true);
        // The annotation belongs to the previous declaration, not to this one.
        expect(hasTestAnnotation(fns[1], 'attribute_item', ['test'])).toBe(false);
    });
});

// A file with thousands of sibling declarations (a generated Rust `impl`) must
// not make each declaration pay for all the siblings before it: `prevAll()`
// builds every one of them as a native node even when the caller breaks early.
describe('sibling walks on a dense declaration list', () => {
    const METHODS = 500;
    const source = `impl Foo {\n${Array.from({ length: METHODS }, (_, i) => `    #[inline]\n    fn m${i}(&self) {}`).join('\n')}\n}`;

    async function lastMethodWithSiblingCounters() {
        const root = await parseAsync('rust', source);
        const fns = root.root().findAll({ rule: { kind: 'function_item' } });
        expect(fns.length).toBe(METHODS);
        const last = fns[METHODS - 1];

        const proto = Object.getPrototypeOf(last);
        const original = { prev: proto.prev, prevAll: proto.prevAll };
        const calls = { prev: 0, prevAll: 0 };
        proto.prev = function (this: unknown) {
            calls.prev++;
            return original.prev.call(this);
        };
        proto.prevAll = function (this: unknown) {
            calls.prevAll++;
            return original.prevAll.call(this);
        };
        const restore = () => {
            proto.prev = original.prev;
            proto.prevAll = original.prevAll;
        };
        return { last, calls, restore };
    }

    it('extractDecorators should visit only the siblings up to the previous declaration', async () => {
        const { last, calls, restore } = await lastMethodWithSiblingCounters();
        try {
            expect(extractDecorators(last, ['attribute_item'])).toEqual(['#[inline]']);
        } finally {
            restore();
        }
        expect(calls.prevAll).toBe(0);
        // Its own attribute, then the previous method, where the walk stops.
        expect(calls.prev).toBe(2);
    });

    it('hasTestAnnotation should visit only the siblings up to the previous declaration', async () => {
        const { last, calls, restore } = await lastMethodWithSiblingCounters();
        try {
            expect(hasTestAnnotation(last, 'attribute_item', ['test'])).toBe(false);
        } finally {
            restore();
        }
        expect(calls.prevAll).toBe(0);
        expect(calls.prev).toBe(2);
    });
});

describe('extractThrows', () => {
    it('should find throw statements in function body', async () => {
        const source = `
function validate(x: number) {
    if (x < 0) {
        throw new ValidationError("negative");
    }
}`;
        const root = await parseAsync(Lang.TypeScript, source);
        const funcNode = root.root().findAll({ rule: { kind: 'function_declaration' } })[0];
        expect(funcNode).toBeTruthy();

        const throws = extractThrows(funcNode, ['throw_statement']);
        expect(throws.length).toBeGreaterThan(0);
        expect(throws[0]).toBe('ValidationError');
    });

    it('should return empty array when no throws', async () => {
        const source = `function ok() { return 42; }`;
        const root = await parseAsync(Lang.TypeScript, source);
        const funcNode = root.root().findAll({ rule: { kind: 'function_declaration' } })[0];
        expect(funcNode).toBeTruthy();

        const throws = extractThrows(funcNode, ['throw_statement']);
        expect(throws).toEqual([]);
    });

    it('should return empty array when throw kinds list is empty', async () => {
        const source = `
function fail() {
    throw new Error("boom");
}`;
        const root = await parseAsync(Lang.TypeScript, source);
        const funcNode = root.root().findAll({ rule: { kind: 'function_declaration' } })[0];
        expect(funcNode).toBeTruthy();

        const throws = extractThrows(funcNode, []);
        expect(throws).toEqual([]);
    });
});
