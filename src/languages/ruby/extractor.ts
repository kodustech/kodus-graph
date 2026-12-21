import type { SgNode, SgRoot } from '@ast-grep/napi';
import type { RawCallSite } from '../../graph/types';
import { type CallExtractionConfig, extractCalls, extractEventSites } from '../../shared/extract-calls';
import { log } from '../../shared/logger';
import { registerCapabilities } from '../capabilities';
import { computeCyclomatic } from '../complexity';
import { registerExtractor, registerReceiverTypes } from '../engine';
import type { ReceiverTypeMap } from '../receiver-types';
import { computeContentHash, leadingStartLine } from '../shared';
import type { ExtractedClass, ExtractedFunction, ExtractedImport, ExtractionResult, LanguageExtractors } from '../spec';
import { RUBY_FIELDS, RUBY_KINDS } from './kinds';

// Branch kinds for Ruby cyclomatic complexity.
// Ruby's grammar reuses bare keywords (`if`, `when`, etc.) as BOTH named
// container-node kinds AND anonymous keyword leaves; the helper filters to
// named nodes to avoid double-counting. `when` (case-arm) is used; outer
// `case` is excluded. `elsif` is a named sibling inside `if`, so both are
// listed. Modifiers (`x if cond`) have their own kind (`if_modifier`).
const RUBY_BRANCH_KINDS = [
    RUBY_KINDS.if,
    RUBY_KINDS.elsif,
    RUBY_KINDS.unless,
    RUBY_KINDS.ifModifier,
    RUBY_KINDS.unlessModifier,
    RUBY_KINDS.while,
    RUBY_KINDS.until,
    RUBY_KINDS.whileModifier,
    RUBY_KINDS.untilModifier,
    RUBY_KINDS.for,
    RUBY_KINDS.when,
    RUBY_KINDS.rescue,
    RUBY_KINDS.conditional,
] as const;

// ---------------------------------------------------------------------------
// Core extraction (returns ExtractionResult directly)
// ---------------------------------------------------------------------------

function extractRubyDirect(rootNode: SgNode, fp: string): ExtractionResult {
    const seen = new Set<string>();

    const classes: ExtractedClass[] = [];
    const functions: ExtractedFunction[] = [];
    const imports: ExtractedImport[] = [];

    // ── Classes ──
    for (const node of rootNode.findAll({ rule: { kind: RUBY_KINDS.classDeclaration } })) {
        const name = node.field(RUBY_FIELDS.name)?.text();
        if (!name || seen.has(`c:${fp}:${name}`)) {
            continue;
        }
        seen.add(`c:${fp}:${name}`);

        const superclass = node.field(RUBY_FIELDS.superclass)?.text() || '';
        classes.push({
            name,
            line_start: node.range().start.line,
            line_end: node.range().end.line,
            extends: superclass,
            implements: [],
            modifiers: '',
            ast_kind: String(node.kind()),
            content_hash: computeContentHash(node.text()),
            is_exported: true, // Ruby classes are public by default
            decorators: [],
        });
    }

    // ── Modules ──
    for (const node of rootNode.findAll({ rule: { kind: RUBY_KINDS.module } })) {
        const name = node.field(RUBY_FIELDS.name)?.text();
        if (!name || seen.has(`c:${fp}:${name}`)) {
            continue;
        }
        seen.add(`c:${fp}:${name}`);
        classes.push({
            name,
            line_start: node.range().start.line,
            line_end: node.range().end.line,
            extends: '',
            implements: [],
            modifiers: '',
            ast_kind: String(node.kind()),
            content_hash: computeContentHash(node.text()),
            is_exported: true, // Ruby modules are public by default
            decorators: [],
        });
    }

    // ── Methods (regular + singleton) ──
    for (const methodKind of [RUBY_KINDS.method, RUBY_KINDS.singletonMethod]) {
        for (const node of rootNode.findAll({ rule: { kind: methodKind } })) {
            const name = node.field(RUBY_FIELDS.name)?.text();
            if (!name) {
                continue;
            }
            const line = node.range().start.line;
            if (seen.has(`m:${fp}:${name}:${line}`)) {
                continue;
            }
            seen.add(`m:${fp}:${name}:${line}`);

            const classAncestor = node
                .ancestors()
                .find((a: SgNode) => a.kind() === RUBY_KINDS.classDeclaration || a.kind() === RUBY_KINDS.module);
            const className = classAncestor?.field(RUBY_FIELDS.name)?.text() || '';

            functions.push({
                name,
                line_start: line,
                line_end: node.range().end.line,
                params: node.field(RUBY_FIELDS.parameters)?.text() || '()',
                returnType: '',
                kind: className ? 'Method' : 'Function',
                className,
                modifiers: '',
                ast_kind: String(node.kind()),
                content_hash: computeContentHash(node.text()),
                isTest: false,
                is_exported: true, // Ruby methods are public by default
                is_async: false, // Ruby has no native async
                decorators: [], // Ruby has no decorators
                throws: [], // Ruby uses raise but no declaration
                leading_line_start: leadingStartLine(node),
                complexity: computeCyclomatic(node, RUBY_BRANCH_KINDS),
            });
        }
    }

    // ── Tests (RSpec: describe/it/context) ──
    for (const p of [
        "describe '$NAME' do $$$BODY end",
        'describe "$NAME" do $$$BODY end',
        "it '$NAME' do $$$BODY end",
        'it "$NAME" do $$$BODY end',
        "context '$NAME' do $$$BODY end",
        'context "$NAME" do $$$BODY end',
    ]) {
        try {
            for (const m of rootNode.findAll(p)) {
                const name = m.getMatch('NAME')?.text();
                if (!name) {
                    continue;
                }
                const key = `t:${fp}:${name}:${m.range().start.line}`;
                if (seen.has(key)) {
                    continue;
                }
                seen.add(key);
                // Emit test blocks as functions with isTest=true so the engine
                // creates graph.tests entries.
                // Skip if an identical function was already extracted at the same location.
                const duplicate = functions.some((f) => f.name === name && f.line_start === m.range().start.line);
                if (!duplicate) {
                    functions.push({
                        name,
                        line_start: m.range().start.line,
                        line_end: m.range().end.line,
                        params: '',
                        returnType: '',
                        kind: 'Function',
                        className: '',
                        modifiers: '',
                        ast_kind: String(m.kind()),
                        content_hash: computeContentHash(m.text()),
                        isTest: true,
                        is_exported: false,
                        is_async: false,
                        decorators: [],
                        throws: [],
                        leading_line_start: leadingStartLine(m),
                        complexity: computeCyclomatic(m, RUBY_BRANCH_KINDS),
                    });
                }
            }
        } catch (err) {
            log.debug('Ruby pattern mismatch', { file: fp, pattern: p, error: String(err) });
        }
    }

    // ── Imports (require/require_relative) ──
    for (const p of [
        "require '$MODULE'",
        'require "$MODULE"',
        "require_relative '$MODULE'",
        'require_relative "$MODULE"',
    ]) {
        try {
            for (const m of rootNode.findAll(p)) {
                const mod = m.getMatch('MODULE')?.text();
                if (mod) {
                    imports.push({
                        module: mod,
                        line: m.range().start.line,
                        names: [],
                        lang: 'ruby',
                    });
                }
            }
        } catch (err) {
            log.debug('Ruby pattern mismatch', { file: fp, pattern: p, error: String(err) });
        }
    }

    return {
        classes,
        functions,
        imports,
        reExports: [],
        interfaces: [],
        enums: [],
        diEntries: [],
    };
}

// ---------------------------------------------------------------------------
// Call extraction
// ---------------------------------------------------------------------------

/** Ruby-specific call extraction config for shared extractCalls(). */
function createRubyCallConfig(): CallExtractionConfig {
    return {
        selfPrefixes: ['self.'],
        superPrefixes: ['super'],
        findEnclosingClass: (node) =>
            node
                .ancestors()
                .find((a: SgNode) => a.kind() === RUBY_KINDS.classDeclaration || a.kind() === RUBY_KINDS.module) ??
            null,
        getParentClass: (classNode) => classNode.field(RUBY_FIELDS.superclass)?.text(),
    };
}

/**
 * Ruby pub/sub method names. `instrument`/`subscribe` cover
 * ActiveSupport::Notifications (string-named events); the rest cover generic
 * emitter gems. Symbol-based buses (Wisper `broadcast(:evt)`) don't match — the
 * arg is a symbol, not a string literal — and are intentionally out of scope.
 */
const RB_EMIT_METHODS: ReadonlySet<string> = new Set([
    'emit',
    'publish',
    'dispatch',
    'broadcast',
    'instrument',
    'trigger',
]);
const RB_LISTEN_METHODS: ReadonlySet<string> = new Set(['on', 'once', 'subscribe']);

/** Value of a Ruby string literal, or undefined when interpolated (`#{…}`) or not a string. */
function rbStringValue(node: SgNode): string | undefined {
    if (String(node.kind()) !== 'string') {
        return undefined;
    }
    const text = node.text();
    if (text.includes('#{')) {
        return undefined; // interpolation
    }
    const m = text.match(/^(['"])([\s\S]*)\1$/);
    return m ? m[2] : undefined;
}

function extractCallsRuby(rootNode: SgNode, fp: string, calls: RawCallSite[]): void {
    // Noise is NOT filtered at extraction. The resolver applies it after the
    // receiver-type tier so user-domain calls survive (see call-resolver.ts).
    const config = createRubyCallConfig();

    extractEventSites(
        rootNode,
        fp,
        { emitMethods: RB_EMIT_METHODS, listenMethods: RB_LISTEN_METHODS, stringValue: rbStringValue },
        calls,
    );

    // Track lines already captured by the pattern-based extraction to avoid duplicates
    const seenLines = new Set<string>();

    extractCalls(rootNode, fp, config, calls);
    for (const c of calls) {
        seenLines.add(`${c.callName}:${c.line}`);
    }

    // ── call nodes: covers both paren and no-paren calls with arguments ──
    // The pattern $CALLEE($$$ARGS) only matches calls with literal parentheses.
    // This loop catches the remaining call nodes (no-paren style).
    for (const node of rootNode.findAll({ rule: { kind: RUBY_KINDS.call } })) {
        const methodNode = node.field(RUBY_FIELDS.method);
        const callName = methodNode?.text();
        if (!callName) {
            continue;
        }
        const line = node.range().start.line;
        const receiver = node.field(RUBY_FIELDS.receiver);

        // Construction: `Foo.new(...)` where `Foo` is a constant. Ruby's `new`
        // is a class method that runs `initialize`; emit a construction call to
        // the class so the constructor tier binds it and the builder threads the
        // edge to `initialize`. Without this, `new` is dropped as noise and the
        // instantiator never reaches the constructor body.
        const recvText = receiver?.text();
        if (callName === 'new' && recvText && /^[A-Z][A-Za-z0-9_]*$/.test(recvText)) {
            if (!seenLines.has(`${recvText}:${line}`)) {
                seenLines.add(`${recvText}:${line}`);
                seenLines.add(`new:${line}`);
                calls.push({ source: fp, callName: recvText, line, isConstruction: true });
            }
            continue;
        }

        if (seenLines.has(`${callName}:${line}`)) {
            continue;
        }
        seenLines.add(`${callName}:${line}`);

        let resolveInClass: string | undefined;
        if (recvText === 'self') {
            const classNode = config.findEnclosingClass(node);
            resolveInClass = classNode?.field(RUBY_FIELDS.name)?.text();
        }

        calls.push({
            source: fp,
            callName,
            line,
            ...(resolveInClass ? { resolveInClass } : {}),
        });
    }

    // ── bare identifiers in body_statement: no-arg, no-paren calls (e.g., `authenticate_user`) ──
    for (const node of rootNode.findAll({ rule: { kind: RUBY_KINDS.identifier } })) {
        const parent = node.parent();
        if (!parent || parent.kind() !== RUBY_KINDS.bodyStatement) {
            continue;
        }
        const callName = node.text();
        const line = node.range().start.line;
        if (seenLines.has(`${callName}:${line}`)) {
            continue;
        }
        seenLines.add(`${callName}:${line}`);

        calls.push({
            source: fp,
            callName,
            line,
        });
    }
}

// ---------------------------------------------------------------------------
// Backward-compat export used by tests/parser/call-extraction.test.ts
// ---------------------------------------------------------------------------

/**
 * Extract raw call sites from a Ruby AST.
 * Detects self.X() and super() to preserve class resolution context.
 */
export function extractCallsFromRuby(root: SgRoot, fp: string, calls: RawCallSite[]): void {
    extractCallsRuby(root.root(), fp, calls);
}

// ---------------------------------------------------------------------------
// LanguageExtractors implementation
// ---------------------------------------------------------------------------

const rubyExtractors: LanguageExtractors = {
    extract(rootNode: SgNode, fp: string): ExtractionResult {
        return extractRubyDirect(rootNode, fp);
    },
    extractCalls(rootNode: SgNode, fp: string, calls: RawCallSite[]): void {
        extractCallsRuby(rootNode, fp, calls);
    },
};

// Receiver-type inference: no-op.
//
// Ruby is duck-typed without type annotations. A `x = Foo.new` binding
// ties `x` to `Foo`, but in practice `x` is commonly reassigned to
// anything, so inferring a single receiver type reliably requires runtime
// data (or a full Ruby-style type inferencer like Sorbet). We register
// an empty map and defer — the resolver falls through to name-based
// cascade with no regression.
function extractReceiverTypesRuby(_root: SgNode, _fp: string): ReceiverTypeMap {
    return new Map();
}

registerExtractor('ruby', rubyExtractors);
registerReceiverTypes('ruby', extractReceiverTypesRuby);

// Capabilities: Ruby has no native async/await (concurrency via threads/fibers/
// gems like async-rb), no first-class decorators (macros like `attr_accessor`
// are method calls, not declaration-level metadata), begin/rescue for
// exceptions, dynamic/duck-typed throughout.
registerCapabilities('ruby', {
    hasAsync: false,
    hasDecorators: false,
    hasExceptions: true,
    hasStaticTypes: false,
    interfaceKind: 'duck',
});
