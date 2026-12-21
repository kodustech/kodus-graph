import type { SgNode } from '@ast-grep/napi';
import type { RawCallSite } from '../../graph/types';
import { type CallExtractionConfig, constructorTypeName, extractCalls } from '../../shared/extract-calls';
import { registerCapabilities } from '../capabilities';
import { computeCyclomatic } from '../complexity';
import { registerDIHeuristics, registerExtractor, registerReceiverTypes } from '../engine';
import { locationKey, type ReceiverTypeMap } from '../receiver-types';
import {
    computeContentHash,
    emptyResult,
    extractModifiers,
    isTestByNaming,
    nodeRange,
    stripImportKeyword,
    leadingStartLine,
} from '../shared';
import type { ExtractionResult, LanguageExtractors } from '../spec';
import { SCALA_FIELDS, SCALA_KINDS } from './kinds';

// Branch kinds for Scala cyclomatic complexity.
// `case_clause` is reused for BOTH match-arms AND catch-arms (Scala catch
// syntax uses pattern matching: `catch { case e: T => ... }`). Including
// both `case_clause` and `catch_clause` would double-count every catch arm.
// Pick `case_clause` alone — it naturally covers match cases and catch cases.
// `if_expression` alone covers `else if` (nested if in alternative).
const SCALA_BRANCH_KINDS = [
    SCALA_KINDS.ifExpression,
    SCALA_KINDS.forExpression,
    SCALA_KINDS.whileExpression,
    SCALA_KINDS.doWhileExpression,
    SCALA_KINDS.caseClause,
] as const;

// ---------------------------------------------------------------------------
// Scala naming helpers
// ---------------------------------------------------------------------------

/**
 * Get the name from an `identifier` child node.
 */
function scalaTypeName(node: SgNode): string | undefined {
    return node
        .children()
        .find((c) => c.kind() === SCALA_KINDS.identifier)
        ?.text();
}

// ---------------------------------------------------------------------------
// Heritage helpers
// ---------------------------------------------------------------------------

/**
 * Extract the superclass from an `extends_clause` child.
 * Scala: `class Foo extends Bar with Trait1 with Trait2`
 * The first type_identifier in extends_clause is the superclass.
 */
function scalaExtends(node: SgNode): string | undefined {
    const extendsClause = node.children().find((c) => c.kind() === SCALA_KINDS.extendsClause);
    if (!extendsClause) {
        return undefined;
    }
    // The first type_identifier in the extends_clause is the parent class/trait
    const typeId = extendsClause.children().find((c) => c.kind() === SCALA_KINDS.typeIdentifier);
    return typeId?.text();
}

/**
 * Extract implemented traits from `extends_clause`.
 * After the first type_identifier, every type_identifier following a `with` keyword
 * is a mixed-in trait.
 */
function scalaImplements(node: SgNode): string[] {
    const extendsClause = node.children().find((c) => c.kind() === SCALA_KINDS.extendsClause);
    if (!extendsClause) {
        return [];
    }

    const traits: string[] = [];
    let afterWith = false;
    for (const child of extendsClause.children()) {
        if (child.kind() === SCALA_KINDS.with) {
            afterWith = true;
            continue;
        }
        if (afterWith && child.kind() === SCALA_KINDS.typeIdentifier) {
            traits.push(child.text());
            afterWith = false;
        }
    }
    return traits;
}

// ---------------------------------------------------------------------------
// Import extraction helpers
// ---------------------------------------------------------------------------

/**
 * Extract the full import path from an import_declaration node.
 * Scala imports: `import com.example.models.User` or `import com.example.services._`
 * The path is built from consecutive `identifier` children joined by `.`.
 */
function extractImportModule(node: SgNode): string {
    const parts: string[] = [];
    for (const child of node.children()) {
        const k = child.kind();
        if (k === SCALA_KINDS.identifier) {
            parts.push(child.text());
        } else if (k === SCALA_KINDS.namespaceWildcard) {
            parts.push('_');
        }
    }

    if (parts.length > 0) {
        return parts.join('.');
    }

    // Fallback: strip import keyword
    return stripImportKeyword(node);
}

// ---------------------------------------------------------------------------
// Export detection
// ---------------------------------------------------------------------------

/**
 * In Scala, everything is public by default unless marked `private` or `protected`.
 */
function scalaIsExported(node: SgNode): boolean {
    const mods = extractModifiers(node);
    return !mods.includes('private') && !mods.includes('protected');
}

// ---------------------------------------------------------------------------
// Annotation extraction
// ---------------------------------------------------------------------------

/**
 * Extract annotations from a Scala node.
 * Annotations are direct `annotation` children of the node (class_definition,
 * function_definition, etc.).
 */
function scalaDecorators(node: SgNode): string[] {
    const decorators: string[] = [];

    for (const child of node.children()) {
        if (child.kind() === SCALA_KINDS.annotation) {
            decorators.push(child.text());
        }
    }

    return [...new Set(decorators)];
}

/**
 * Extract throws from `@throws` annotations.
 * In Scala, `@throws[ExceptionType]` declares checked exceptions.
 */
function scalaThrows(node: SgNode): string[] {
    const throws: string[] = [];

    for (const child of node.children()) {
        if (child.kind() === SCALA_KINDS.annotation) {
            const text = child.text();
            const match = text.match(/@throws\[([^\]]+)\]/);
            if (match) {
                throws.push(match[1]);
            }
        }
    }

    return throws;
}

// ---------------------------------------------------------------------------
// Parameter and return type helpers
// ---------------------------------------------------------------------------

function scalaParams(node: SgNode): string {
    const params = node.children().find((c) => c.kind() === SCALA_KINDS.parameters);
    return params ? params.text() : '()';
}

function scalaReturnType(node: SgNode): string {
    // Look for type_identifier or generic_type after ':'
    const children = node.children();
    let afterColon = false;
    for (const child of children) {
        if (child.kind() === SCALA_KINDS.colon) {
            afterColon = true;
            continue;
        }
        if (afterColon) {
            const k = child.kind();
            if (k === SCALA_KINDS.typeIdentifier || k === SCALA_KINDS.genericType) {
                return child.text();
            }
        }
    }
    return '';
}

// ---------------------------------------------------------------------------
// Trait method extraction
// ---------------------------------------------------------------------------

/**
 * Extract method names from a trait body.
 * In Scala, traits can have abstract methods (function_declaration)
 * and concrete methods (function_definition).
 */
function scalaTraitMethods(node: SgNode): string[] {
    const body = node.children().find((c) => c.kind() === SCALA_KINDS.templateBody);
    if (!body) {
        return [];
    }

    const methods: string[] = [];
    for (const child of body.children()) {
        if (child.kind() === SCALA_KINDS.functionDeclaration || child.kind() === SCALA_KINDS.functionDefinition) {
            const name = child.children().find((c) => c.kind() === SCALA_KINDS.identifier);
            if (name) {
                methods.push(name.text());
            }
        }
    }
    return methods;
}

// ---------------------------------------------------------------------------
// Test detection config
// ---------------------------------------------------------------------------

const FILE_PATTERNS = [/Test\.scala$/, /Spec\.scala$/, /Suite\.scala$/, /test/i];
const FUNC_PATTERNS = [/^test/i];

// ---------------------------------------------------------------------------
// Scala extractor
// ---------------------------------------------------------------------------

export const scalaExtractors: LanguageExtractors = {
    extract(root: SgNode, fp: string): ExtractionResult {
        const result = emptyResult();

        // ── Classes (class_definition) ──────────────────────────────────
        for (const node of root.findAll({ rule: { kind: SCALA_KINDS.classDefinition } })) {
            const name = scalaTypeName(node);
            if (!name) {
                continue;
            }

            const extendsVal = scalaExtends(node) || '';
            const implementsVal = scalaImplements(node);
            const classModifiers = extractModifiers(node);
            const range = nodeRange(node);

            // Check if it's a case class
            const isCaseClass = node.children().some((c) => c.kind() === SCALA_KINDS.case);
            const modStr = isCaseClass ? (classModifiers ? `case ${classModifiers}` : 'case') : classModifiers;

            result.classes.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                extends: extendsVal,
                implements: implementsVal,
                ast_kind: String(node.kind()),
                modifiers: modStr,
                content_hash: computeContentHash(node.text()),
                is_exported: scalaIsExported(node),
                decorators: scalaDecorators(node),
            });

            // Synthesize a Constructor node for the primary constructor when the
            // class body runs initialization calls (`val x = H.helper()`). Those
            // run at construction time but sit outside any method, so without a
            // constructor to own them the builder drops them (no enclosing
            // function) and the instantiator never reaches them. Spanning the
            // class range lets body-level calls attribute here while real
            // methods (higher line_start) still win.
            const templateBody = node.children().find((c) => c.kind() === SCALA_KINDS.templateBody);
            const hasInitCalls = templateBody
                ?.children()
                .some(
                    (c) =>
                        c.kind() === SCALA_KINDS.valDefinition &&
                        c.findAll({ rule: { kind: SCALA_KINDS.callExpression } }).length > 0,
                );
            if (hasInitCalls) {
                result.functions.push({
                    name: '<init>',
                    line_start: range.line_start,
                    line_end: range.line_end,
                    params: '()',
                    returnType: '',
                    kind: 'Constructor',
                    ast_kind: String(node.kind()),
                    className: name,
                    modifiers: '',
                    content_hash: computeContentHash(`${name}.<init>`),
                    isTest: false,
                    is_exported: scalaIsExported(node),
                    is_async: false,
                    decorators: [],
                    throws: [],
                    complexity: 1,
                });
            }
        }

        // ── Objects (object_definition) ─────────────────────────────────
        for (const node of root.findAll({ rule: { kind: SCALA_KINDS.objectDefinition } })) {
            const name = scalaTypeName(node);
            if (!name) {
                continue;
            }

            const extendsVal = scalaExtends(node) || '';
            const implementsVal = scalaImplements(node);
            const classModifiers = extractModifiers(node);
            const range = nodeRange(node);

            // Check if it's a case object
            const isCaseObject = node.children().some((c) => c.kind() === SCALA_KINDS.case);
            const modStr = isCaseObject ? (classModifiers ? `case ${classModifiers}` : 'case') : classModifiers;

            result.classes.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                extends: extendsVal,
                implements: implementsVal,
                ast_kind: String(node.kind()),
                modifiers: modStr,
                content_hash: computeContentHash(node.text()),
                is_exported: scalaIsExported(node),
                decorators: scalaDecorators(node),
            });
        }

        // ── Traits (trait_definition) → interfaces ──────────────────────
        for (const node of root.findAll({ rule: { kind: SCALA_KINDS.traitDefinition } })) {
            const name = scalaTypeName(node);
            if (!name) {
                continue;
            }

            const range = nodeRange(node);
            result.interfaces.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                methods: scalaTraitMethods(node),
                ast_kind: String(node.kind()),
                content_hash: computeContentHash(node.text()),
                is_exported: scalaIsExported(node),
            });
        }

        // ── Functions with body (function_definition) ───────────────────
        for (const node of root.findAll({ rule: { kind: SCALA_KINDS.functionDefinition } })) {
            const name = scalaTypeName(node);
            if (!name) {
                continue;
            }

            let className = '';
            const classAncestor = node.ancestors().find((a: SgNode) => {
                const k = String(a.kind());
                return (
                    k === SCALA_KINDS.classDefinition ||
                    k === SCALA_KINDS.objectDefinition ||
                    k === SCALA_KINDS.traitDefinition
                );
            });
            if (classAncestor) {
                className = scalaTypeName(classAncestor) || '';
            }

            const kind: 'Function' | 'Method' | 'Constructor' = className ? 'Method' : 'Function';

            // Test detection
            const isTest = isTestByNaming(fp, name, FILE_PATTERNS, FUNC_PATTERNS, 'or');

            const funcModifiers = extractModifiers(node);
            const range = nodeRange(node);

            result.functions.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                params: scalaParams(node),
                returnType: scalaReturnType(node),
                kind,
                ast_kind: String(node.kind()),
                className,
                modifiers: funcModifiers,
                content_hash: computeContentHash(node.text()),
                isTest,
                is_exported: scalaIsExported(node),
                is_async: false, // Scala has no async keyword; uses Futures
                decorators: scalaDecorators(node),
                throws: scalaThrows(node),
                leading_line_start: leadingStartLine(node),
                complexity: computeCyclomatic(node, SCALA_BRANCH_KINDS),
            });
        }

        // ── Abstract functions (function_declaration — no body) ─────────
        for (const node of root.findAll({ rule: { kind: SCALA_KINDS.functionDeclaration } })) {
            const name = scalaTypeName(node);
            if (!name) {
                continue;
            }

            let className = '';
            const classAncestor = node.ancestors().find((a: SgNode) => {
                const k = String(a.kind());
                return (
                    k === SCALA_KINDS.classDefinition ||
                    k === SCALA_KINDS.objectDefinition ||
                    k === SCALA_KINDS.traitDefinition
                );
            });
            if (classAncestor) {
                className = scalaTypeName(classAncestor) || '';
            }

            const kind: 'Function' | 'Method' | 'Constructor' = className ? 'Method' : 'Function';

            const isTest = isTestByNaming(fp, name, FILE_PATTERNS, FUNC_PATTERNS, 'or');

            const funcModifiers = extractModifiers(node);
            const range = nodeRange(node);

            result.functions.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                params: scalaParams(node),
                returnType: scalaReturnType(node),
                kind,
                ast_kind: String(node.kind()),
                className,
                modifiers: funcModifiers,
                content_hash: computeContentHash(node.text()),
                isTest,
                is_exported: scalaIsExported(node),
                is_async: false,
                decorators: scalaDecorators(node),
                throws: scalaThrows(node),
                leading_line_start: leadingStartLine(node),
                complexity: computeCyclomatic(node, SCALA_BRANCH_KINDS),
            });
        }

        // ── Imports ─────────────────────────────────────────────────────
        for (const node of root.findAll({ rule: { kind: SCALA_KINDS.importDeclaration } })) {
            const module = extractImportModule(node);
            if (!module) {
                continue;
            }
            result.imports.push({
                module,
                line: node.range().start.line,
                names: [module],
                lang: 'scala',
            });
        }

        return result;
    },

    extractCalls(root: SgNode, fp: string, calls: RawCallSite[]): void {
        const findEnclosingClass = (node: SgNode): SgNode | null => {
            return (
                node.ancestors().find((a) => {
                    const k = String(a.kind());
                    return (
                        k === SCALA_KINDS.classDefinition ||
                        k === SCALA_KINDS.objectDefinition ||
                        k === SCALA_KINDS.traitDefinition
                    );
                }) ?? null
            );
        };

        const config: CallExtractionConfig = {
            selfPrefixes: ['this.'],
            superPrefixes: ['super.'],
            findEnclosingClass,
            getParentClass: (classNode) => {
                return scalaExtends(classNode);
            },
        };
        extractCalls(root, fp, config, calls);

        // Constructor calls: `new Foo(...)`. The `$CALLEE($$$ARGS)` pattern
        // doesn't reach the type inside an instance_expression, so emit a
        // construction call to the class here; the constructor tier binds it and
        // the builder threads the edge to the synthesized `<init>` node.
        for (const inst of root.findAll({ rule: { kind: SCALA_KINDS.instanceExpression } })) {
            const ti = inst
                .children()
                .find((c) => c.kind() === SCALA_KINDS.typeIdentifier || c.kind() === SCALA_KINDS.identifier);
            let typeName = ti?.text();
            if (!typeName) {
                const innerCall = inst.children().find((c) => c.kind() === SCALA_KINDS.callExpression);
                const fn = innerCall?.field(SCALA_FIELDS.function);
                if (fn?.kind() === SCALA_KINDS.identifier || fn?.kind() === SCALA_KINDS.typeIdentifier) {
                    typeName = fn.text();
                }
            }
            const name = typeName ? constructorTypeName(typeName) : undefined;
            if (!name) {
                continue;
            }
            const r = (ti ?? inst).range().end;
            calls.push({ source: fp, callName: name, line: r.line, column: r.column, isConstruction: true });
        }
    },
};

// Receiver-type inference: `val x = new Foo()` (instance_expression),
// `val y: Bar = ...` (explicit type).
function extractReceiverTypesScala(root: SgNode, fp: string): ReceiverTypeMap {
    const out: ReceiverTypeMap = new Map();
    const bindings = new Map<string, string>();
    for (const vd of root.findAll({ rule: { kind: SCALA_KINDS.valDefinition } })) {
        const kids = vd.children();
        const name = kids.find((c: SgNode) => c.kind() === SCALA_KINDS.identifier)?.text();
        if (!name) {
            continue;
        }
        const explicitType = kids.find((c: SgNode) => c.kind() === SCALA_KINDS.typeIdentifier);
        let typeName: string | undefined = explicitType?.text();
        if (!typeName) {
            const inst = kids.find((c: SgNode) => c.kind() === SCALA_KINDS.instanceExpression);
            if (inst) {
                // `new Foo()` — final identifier inside is the type.
                const ti = inst
                    .children()
                    .find(
                        (c: SgNode) => c.kind() === SCALA_KINDS.typeIdentifier || c.kind() === SCALA_KINDS.identifier,
                    );
                typeName = ti?.text();
                if (!typeName) {
                    // Might wrap call_expression → function identifier.
                    const innerCall = inst.children().find((c: SgNode) => c.kind() === SCALA_KINDS.callExpression);
                    const fn = innerCall?.field(SCALA_FIELDS.function);
                    if (fn?.kind() === SCALA_KINDS.identifier || fn?.kind() === SCALA_KINDS.typeIdentifier) {
                        typeName = fn.text();
                    }
                }
            }
        }
        // Scala `val x = factory()` — emit `@CALLEE:` marker. Only when the
        // RHS is a bare call_expression with an identifier function (lowercase
        // factory function). Uppercase identifiers go through the
        // instance_expression / new path above.
        if (!typeName) {
            const call = kids.find((c: SgNode) => c.kind() === SCALA_KINDS.callExpression);
            const fn = call?.field(SCALA_FIELDS.function);
            if (fn?.kind() === SCALA_KINDS.identifier) {
                const fnName = fn.text();
                if (fnName.length > 0 && fnName[0] === fnName[0].toLowerCase()) {
                    typeName = `@CALLEE:${fnName}`;
                }
            }
        }
        if (typeName) {
            bindings.set(name, typeName);
        }
    }
    // Function/method parameters with explicit types — `def handle(repo: Repo)` —
    // become bindings inside the body so `repo.find()` resolves at the receiver
    // tier. Scala tree-sitter exposes `parameters > parameter > [identifier, type]`.
    for (const fn of root.findAll({ rule: { kind: SCALA_KINDS.functionDefinition } })) {
        const paramsNodes = fn.children().filter((c: SgNode) => c.kind() === SCALA_KINDS.parameters);
        for (const params of paramsNodes) {
            for (const p of params.children()) {
                if (p.kind() !== SCALA_KINDS.parameter) {
                    continue;
                }
                const name = p
                    .children()
                    .find((c: SgNode) => c.kind() === SCALA_KINDS.identifier)
                    ?.text();
                const typeNode = p
                    .children()
                    .find(
                        (c: SgNode) => c.kind() === SCALA_KINDS.typeIdentifier || c.kind() === SCALA_KINDS.genericType,
                    );
                if (!name || !typeNode) {
                    continue;
                }
                const typeName =
                    typeNode.kind() === SCALA_KINDS.genericType
                        ? (typeNode
                              .children()
                              .find((c: SgNode) => c.kind() === SCALA_KINDS.typeIdentifier)
                              ?.text() ?? typeNode.text())
                        : typeNode.text();
                if (typeName) {
                    bindings.set(name, typeName);
                }
            }
        }
    }

    for (const ce of root.findAll({ rule: { kind: SCALA_KINDS.callExpression } })) {
        const fn = ce.field(SCALA_FIELDS.function);
        if (!fn || fn.kind() !== SCALA_KINDS.fieldExpression) {
            continue;
        }
        const base = fn.children()[0];
        if (!base || base.kind() !== SCALA_KINDS.identifier) {
            continue;
        }
        const baseText = base.text();
        let typeName = bindings.get(baseText);
        // Static method call heuristic: PascalCase receiver = class/object reference.
        if (!typeName && /^[A-Z][A-Za-z0-9_]*$/.test(baseText)) {
            typeName = baseText;
        }
        if (!typeName) {
            continue;
        }
        const r = fn.range().end;
        out.set(locationKey(fp, r.line, r.column), typeName);
    }
    return out;
}

registerExtractor('scala', scalaExtractors);
registerReceiverTypes('scala', extractReceiverTypesScala);

// Capabilities: async via Future/Akka + Scala 3 `async { }`, annotations,
// try/catch exceptions, static types, structural refinements plus traits
// (traits are closer to structural in idiomatic Scala mixins).
registerCapabilities('scala', {
    hasAsync: true,
    hasDecorators: true,
    hasExceptions: true,
    hasStaticTypes: true,
    interfaceKind: 'structural',
});

// DI heuristic: Scala/Play projects mirror the Java/Spring convention.
function scalaDiHeuristics(typeName: string): string[] {
    return [`${typeName}Impl`, `Default${typeName}`];
}

registerDIHeuristics('scala', scalaDiHeuristics);
