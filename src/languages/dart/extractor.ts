import type { SgNode } from '@ast-grep/napi';
import type { RawCallSite } from '../../graph/types';
import { registerCapabilities } from '../capabilities';
import { computeCyclomatic } from '../complexity';
import { registerExtractor, registerReceiverTypes } from '../engine';
import { locationKey, type ReceiverTypeMap } from '../receiver-types';
import {
    computeContentHash,
    emptyResult,
    extractModifiers,
    isTestByNaming,
    nodeRange,
    leadingStartLine,
} from '../shared';
import type { ExtractionResult, LanguageExtractors } from '../spec';
import { DART_FORMAL_PARAMETER_SUFFIX, DART_KINDS } from './kinds';

// Branch kinds for Dart cyclomatic complexity.
// Empirically verified: Dart uses `switch_label` (NOT `case_statement`) as
// the per-case kind. `if_statement` alone covers `else if`. Dart has two
// `for_statement` forms (classic + for-in) but both share the kind.
const DART_BRANCH_KINDS = [
    DART_KINDS.ifStatement,
    DART_KINDS.forStatement,
    DART_KINDS.whileStatement,
    DART_KINDS.doStatement,
    DART_KINDS.switchLabel,
    DART_KINDS.catchClause,
    DART_KINDS.conditionalExpression,
] as const;

/**
 * Dart `method_signature` / `function_signature` nodes contain only the
 * signature; the body lives in a sibling `function_body`. Compute complexity
 * against the body (if present) since branching statements live there.
 */
function dartComplexityRoot(sigNode: SgNode): SgNode {
    const nextSib = sigNode.next();
    if (nextSib && nextSib.kind() === DART_KINDS.functionBody) {
        return nextSib;
    }
    return sigNode;
}

// ---------------------------------------------------------------------------
// Dart naming helpers
// ---------------------------------------------------------------------------

/**
 * Get the name from an `identifier` child node.
 */
function dartName(node: SgNode): string | undefined {
    return node
        .children()
        .find((c) => c.kind() === DART_KINDS.identifier)
        ?.text();
}

// ---------------------------------------------------------------------------
// Heritage helpers
// ---------------------------------------------------------------------------

/**
 * Extract the superclass from a class_definition's `superclass` child.
 * Dart: `class Foo extends Bar with Baz` — the `superclass` node contains
 * `extends Bar` (and optionally `with Mixin`).
 */
function dartExtends(node: SgNode): string | undefined {
    const superclass = node.children().find((c) => c.kind() === DART_KINDS.superclass);
    if (!superclass) {
        return undefined;
    }
    const typeId = superclass.children().find((c) => c.kind() === DART_KINDS.typeIdentifier);
    return typeId?.text();
}

/**
 * Extract implemented interfaces from a class_definition's `interfaces` child.
 * Dart: `class Foo implements Bar, Baz`
 */
function dartImplements(node: SgNode): string[] {
    const interfaces = node.children().find((c) => c.kind() === DART_KINDS.interfaces);
    if (!interfaces) {
        return [];
    }
    return interfaces
        .children()
        .filter((c) => c.kind() === DART_KINDS.typeIdentifier)
        .map((c) => c.text());
}

/**
 * Extract mixins from a class_definition's superclass `mixins` child.
 * Dart: `class Foo extends Bar with Mixin1, Mixin2`
 * The `mixins` node lives inside the `superclass` node.
 */
function dartMixins(node: SgNode): string[] {
    const superclass = node.children().find((c) => c.kind() === DART_KINDS.superclass);
    if (superclass) {
        const mixins = superclass.children().find((c) => c.kind() === DART_KINDS.mixins);
        if (mixins) {
            return mixins
                .children()
                .filter((c) => c.kind() === DART_KINDS.typeIdentifier)
                .map((c) => c.text());
        }
    }
    return [];
}

// ---------------------------------------------------------------------------
// Export detection
// ---------------------------------------------------------------------------

/**
 * In Dart, names starting with `_` are library-private (not exported).
 * Everything else is public.
 */
function dartIsExported(name: string): boolean {
    return !name.startsWith('_');
}

// ---------------------------------------------------------------------------
// Async detection
// ---------------------------------------------------------------------------

/**
 * Check if a Dart function/method is async.
 * Looks for `async` keyword in the sibling `function_body` node,
 * or for `Future` return type in the function_signature.
 */
function dartIsAsync(node: SgNode): boolean {
    // For method_signature nodes, look at the next sibling (function_body)
    const nextSib = node.next();
    if (nextSib && nextSib.kind() === DART_KINDS.functionBody) {
        if (nextSib.children().some((c) => c.kind() === DART_KINDS.async)) {
            return true;
        }
    }

    // Check for Future return type
    const funcSig =
        node.kind() === DART_KINDS.functionSignature
            ? node
            : node.children().find((c) => c.kind() === DART_KINDS.functionSignature);
    if (funcSig) {
        const returnType = funcSig.children().find((c) => c.kind() === DART_KINDS.typeIdentifier);
        if (returnType && returnType.text() === 'Future') {
            return true;
        }
    }

    return false;
}

// ---------------------------------------------------------------------------
// Decorator/annotation extraction
// ---------------------------------------------------------------------------

/**
 * Extract annotations from Dart nodes.
 * Dart has `marker_annotation` (@override, @protected) and
 * `annotation` (@Deprecated('msg')) as previous siblings.
 */
function dartDecorators(node: SgNode): string[] {
    const decorators: string[] = [];

    for (const sib of node.prevAll()) {
        const k = sib.kind();
        if (k === DART_KINDS.markerAnnotation || k === DART_KINDS.annotation) {
            decorators.push(sib.text());
        }
    }

    return [...new Set(decorators)];
}

// ---------------------------------------------------------------------------
// Parameter and return type helpers
// ---------------------------------------------------------------------------

function dartParams(node: SgNode): string {
    const funcSig =
        node.kind() === DART_KINDS.functionSignature
            ? node
            : node.children().find((c) => c.kind() === DART_KINDS.functionSignature);
    if (!funcSig) {
        return '()';
    }
    const params = funcSig.children().find((c) => c.kind() === DART_KINDS.formalParameterList);
    return params ? params.text() : '()';
}

function dartReturnType(node: SgNode): string {
    const funcSig =
        node.kind() === DART_KINDS.functionSignature
            ? node
            : node.children().find((c) => c.kind() === DART_KINDS.functionSignature);
    if (!funcSig) {
        return '';
    }

    const children = funcSig.children();
    // Return type is the first type_identifier or void_type before the function name
    for (const child of children) {
        const k = child.kind();
        if (k === DART_KINDS.typeIdentifier || k === DART_KINDS.voidType) {
            return child.text();
        }
        if (k === DART_KINDS.identifier) {
            break; // reached the function name without finding a return type
        }
    }
    return '';
}

// ---------------------------------------------------------------------------
// Method extraction helpers
// ---------------------------------------------------------------------------

/**
 * Extract method signatures from an abstract class body.
 * In Dart, abstract class methods appear as `declaration` > `function_signature`
 * (without a function_body).
 */
function dartAbstractMethods(node: SgNode): string[] {
    const body = node.children().find((c) => c.kind() === DART_KINDS.classBody);
    if (!body) {
        return [];
    }

    const methods: string[] = [];
    for (const child of body.children()) {
        if (child.kind() === DART_KINDS.declaration) {
            const funcSig = child.children().find((c) => c.kind() === DART_KINDS.functionSignature);
            if (funcSig) {
                const name = funcSig.children().find((c) => c.kind() === DART_KINDS.identifier);
                if (name) {
                    methods.push(name.text());
                }
            }
        }
    }
    return methods;
}

// ---------------------------------------------------------------------------
// Test detection config
// ---------------------------------------------------------------------------

const FILE_PATTERNS = [/_test\.dart$/, /test_.*\.dart$/];
const FUNC_PATTERNS = [/^test/];

// ---------------------------------------------------------------------------
// Dart extractor
// ---------------------------------------------------------------------------

export const dartExtractors: LanguageExtractors = {
    extract(root: SgNode, fp: string): ExtractionResult {
        const result = emptyResult();

        // ── Classes (class_definition — non-abstract) ──────────────────
        for (const node of root.findAll({ rule: { kind: DART_KINDS.classDefinition } })) {
            const isAbstract = node.children().some((c) => c.kind() === DART_KINDS.abstract);

            // Abstract classes are treated as interfaces
            if (isAbstract) {
                const name = dartName(node);
                if (!name) {
                    continue;
                }

                const range = nodeRange(node);
                result.interfaces.push({
                    name,
                    line_start: range.line_start,
                    line_end: range.line_end,
                    methods: dartAbstractMethods(node),
                    ast_kind: String(node.kind()),
                    content_hash: computeContentHash(node.text()),
                    is_exported: dartIsExported(name),
                });
                continue;
            }

            const name = dartName(node);
            if (!name) {
                continue;
            }

            const extendsVal = dartExtends(node) || '';
            const implementsVal = dartImplements(node);
            const mixins = dartMixins(node);
            // Append mixins to implements for full heritage picture
            const allImplements = [...implementsVal, ...mixins];

            const classModifiers = extractModifiers(node);
            const range = nodeRange(node);

            result.classes.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                extends: extendsVal,
                implements: allImplements,
                ast_kind: String(node.kind()),
                modifiers: classModifiers,
                content_hash: computeContentHash(node.text()),
                is_exported: dartIsExported(name),
                decorators: dartDecorators(node),
            });
        }

        // ── Mixins (mixin_declaration) ────────────────────────────────
        for (const node of root.findAll({ rule: { kind: DART_KINDS.mixinDeclaration } })) {
            const name = dartName(node);
            if (!name) {
                continue;
            }

            // Mixins can have `on` constraints (superclass requirements)
            const onTypes: string[] = [];
            let foundOn = false;
            for (const child of node.children()) {
                if (child.kind() === DART_KINDS.on) {
                    foundOn = true;
                    continue;
                }
                if (foundOn && child.kind() === DART_KINDS.typeIdentifier) {
                    onTypes.push(child.text());
                    foundOn = false;
                }
                if (child.kind() === DART_KINDS.classBody) {
                    break;
                }
            }

            const range = nodeRange(node);
            result.classes.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                extends: '',
                implements: onTypes, // "on BaseClass" as constraint
                ast_kind: String(node.kind()),
                modifiers: 'mixin',
                content_hash: computeContentHash(node.text()),
                is_exported: dartIsExported(name),
                decorators: dartDecorators(node),
            });
        }

        // ── Enums (enum_declaration) ──────────────────────────────────
        for (const node of root.findAll({ rule: { kind: DART_KINDS.enumDeclaration } })) {
            const name = dartName(node);
            if (!name) {
                continue;
            }

            const range = nodeRange(node);
            result.enums.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                ast_kind: String(node.kind()),
                content_hash: computeContentHash(node.text()),
                is_exported: dartIsExported(name),
            });
        }

        // ── Methods (method_signature inside class_body) ──────────────
        for (const node of root.findAll({ rule: { kind: DART_KINDS.methodSignature } })) {
            const funcSig = node.children().find((c) => c.kind() === DART_KINDS.functionSignature);
            // Also handle factory_constructor_signature, getter_signature, setter_signature
            const factorySig = node.children().find((c) => c.kind() === DART_KINDS.factoryConstructorSignature);
            const getterSig = node.children().find((c) => c.kind() === DART_KINDS.getterSignature);
            const setterSig = node.children().find((c) => c.kind() === DART_KINDS.setterSignature);

            let name: string | undefined;
            let params = '()';
            let returnType = '';
            let isStatic = false;

            if (funcSig) {
                name = funcSig
                    .children()
                    .find((c) => c.kind() === DART_KINDS.identifier)
                    ?.text();
                params = dartParams(funcSig);
                returnType = dartReturnType(funcSig);
                isStatic = node.children().some((c) => c.kind() === DART_KINDS.static);
            } else if (factorySig) {
                // Factory constructor: factory Foo.create()
                const ids = factorySig.children().filter((c) => c.kind() === DART_KINDS.identifier);
                name = ids.length >= 2 ? `${ids[0].text()}.${ids[1].text()}` : ids[0]?.text();
                const fparams = factorySig.children().find((c) => c.kind() === DART_KINDS.formalParameterList);
                params = fparams ? fparams.text() : '()';
            } else if (getterSig) {
                name = getterSig
                    .children()
                    .find((c) => c.kind() === DART_KINDS.identifier)
                    ?.text();
                returnType = dartReturnType(getterSig);
            } else if (setterSig) {
                name = setterSig
                    .children()
                    .find((c) => c.kind() === DART_KINDS.identifier)
                    ?.text();
                const sparams = setterSig.children().find((c) => c.kind() === DART_KINDS.formalParameterList);
                params = sparams ? sparams.text() : '()';
            }

            if (!name) {
                continue;
            }

            // Find enclosing class
            let className = '';
            const classAncestor = node.ancestors().find((a: SgNode) => {
                const k = String(a.kind());
                return (
                    k === DART_KINDS.classDefinition ||
                    k === DART_KINDS.mixinDeclaration ||
                    k === DART_KINDS.extensionDeclaration
                );
            });
            if (classAncestor) {
                className = dartName(classAncestor) || '';
            }

            const kind: 'Function' | 'Method' | 'Constructor' = factorySig ? 'Constructor' : 'Method';
            const isTest = isTestByNaming(fp, name, FILE_PATTERNS, FUNC_PATTERNS, 'or');

            // Build modifiers string
            const modParts: string[] = [];
            if (isStatic) {
                modParts.push('static');
            }
            const existingMods = extractModifiers(node);
            if (existingMods) {
                modParts.push(existingMods);
            }

            const range = nodeRange(node);

            // Get the full text including the function_body (next sibling)
            const nextSib = node.next();
            const fullText =
                nextSib && nextSib.kind() === DART_KINDS.functionBody
                    ? `${node.text()} ${nextSib.text()}`
                    : node.text();

            result.functions.push({
                name,
                line_start: range.line_start,
                line_end:
                    nextSib && nextSib.kind() === DART_KINDS.functionBody ? nextSib.range().end.line : range.line_end,
                params,
                returnType,
                kind,
                ast_kind: String(node.kind()),
                className,
                modifiers: modParts.join(' '),
                content_hash: computeContentHash(fullText),
                isTest,
                is_exported: dartIsExported(name),
                is_async: dartIsAsync(node),
                decorators: dartDecorators(node),
                throws: [], // Dart has no throws clause
                leading_line_start: leadingStartLine(node),
                complexity: computeCyclomatic(dartComplexityRoot(node), DART_BRANCH_KINDS),
            });
        }

        // ── Constructors (constructor_signature inside declaration) ────
        for (const node of root.findAll({ rule: { kind: DART_KINDS.constructorSignature } })) {
            const name = node
                .children()
                .find((c) => c.kind() === DART_KINDS.identifier)
                ?.text();
            if (!name) {
                continue;
            }

            // Find enclosing class
            let className = '';
            const classAncestor = node.ancestors().find((a: SgNode) => {
                const k = String(a.kind());
                return k === DART_KINDS.classDefinition;
            });
            if (classAncestor) {
                className = dartName(classAncestor) || '';
            }

            const params = node.children().find((c) => c.kind() === DART_KINDS.formalParameterList);
            const range = nodeRange(node);

            result.functions.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                params: params ? params.text() : '()',
                returnType: '',
                kind: 'Constructor',
                ast_kind: String(node.kind()),
                className,
                modifiers: '',
                content_hash: computeContentHash(node.text()),
                isTest: false,
                is_exported: dartIsExported(name),
                is_async: false,
                decorators: [],
                throws: [],
                leading_line_start: leadingStartLine(node),
                complexity: computeCyclomatic(dartComplexityRoot(node), DART_BRANCH_KINDS),
            });
        }

        // ── Top-level functions (function_signature at program level) ─
        for (const node of root.findAll({ rule: { kind: DART_KINDS.functionSignature } })) {
            // Skip function_signatures inside method_signature, declaration, etc.
            const parent = node.parent();
            if (parent && (parent.kind() === DART_KINDS.methodSignature || parent.kind() === DART_KINDS.declaration)) {
                continue;
            }

            const name = node
                .children()
                .find((c) => c.kind() === DART_KINDS.identifier)
                ?.text();
            if (!name) {
                continue;
            }

            // Make sure it's not inside a class body (abstract method declarations)
            const inClassBody = node.ancestors().some((a: SgNode) => a.kind() === DART_KINDS.classBody);
            if (inClassBody) {
                continue;
            }

            const isTest = isTestByNaming(fp, name, FILE_PATTERNS, FUNC_PATTERNS, 'or');
            const range = nodeRange(node);

            // Get the function_body (next sibling)
            const nextSib = node.next();
            const hasBody = nextSib && nextSib.kind() === DART_KINDS.functionBody;
            const fullText = hasBody ? `${node.text()} ${nextSib.text()}` : node.text();

            result.functions.push({
                name,
                line_start: range.line_start,
                line_end: hasBody ? nextSib.range().end.line : range.line_end,
                params: dartParams(node),
                returnType: dartReturnType(node),
                kind: 'Function',
                ast_kind: String(node.kind()),
                className: '',
                modifiers: '',
                content_hash: computeContentHash(fullText),
                isTest,
                is_exported: dartIsExported(name),
                is_async: dartIsAsync(node),
                decorators: dartDecorators(node),
                throws: [],
                leading_line_start: leadingStartLine(node),
                complexity: computeCyclomatic(dartComplexityRoot(node), DART_BRANCH_KINDS),
            });
        }

        // ── Imports (import_or_export) ─────────────────────────────────
        for (const node of root.findAll({ rule: { kind: DART_KINDS.importOrExport } })) {
            const uriNode = node.findAll({ rule: { kind: DART_KINDS.uri } })[0];
            if (!uriNode) {
                continue;
            }

            // Strip quotes from URI
            const rawUri = uriNode.text().replace(/^['"]|['"]$/g, '');
            if (!rawUri) {
                continue;
            }

            result.imports.push({
                module: rawUri,
                line: node.range().start.line,
                names: [rawUri],
                lang: 'dart',
            });
        }

        return result;
    },

    extractCalls(root: SgNode, fp: string, calls: RawCallSite[]): void {
        // The shared `$CALLEE($$$ARGS)` pattern is rejected outright by Dart's
        // tree-sitter grammar ("Multiple AST nodes are detected") because Dart
        // encodes calls as sibling nodes rather than a single wrapper:
        //   bare():         identifier[bare] + selector[(args)]
        //   x.method():     identifier[x]   + selector[.method]
        //                                   + selector[(args)]
        //   this.method():  this            + selector[.method]
        //                                   + selector[(args)]
        //   super.method(): super + unconditional_assignable_selector[.method]
        //                         + selector[(args)]
        // We walk every `selector` that owns an `argument_part` child, then
        // look backward through its siblings to resolve the callee name and
        // optional `this`/`super` receiver.

        const findEnclosingClass = (node: SgNode): SgNode | null =>
            node.ancestors().find((a) => {
                const k = String(a.kind());
                return k === DART_KINDS.classDefinition || k === DART_KINDS.mixinDeclaration;
            }) ?? null;

        const getParentClass = (classNode: SgNode): string | undefined => {
            const superclass = classNode.children().find((c) => c.kind() === DART_KINDS.superclass);
            if (!superclass) {
                return undefined;
            }
            const typeId = superclass.children().find((c) => c.kind() === DART_KINDS.typeIdentifier);
            return typeId?.text();
        };

        /** Extract the method name from a `.name` access-selector node. */
        const nameFromAccess = (access: SgNode): string | undefined => {
            // access may be `selector` wrapping `unconditional_assignable_selector`
            // (for regular `x.method`) OR a bare `unconditional_assignable_selector`
            // (for `super.method`).
            const inner =
                access.kind() === DART_KINDS.unconditionalAssignableSelector
                    ? access
                    : access.children().find((c) => c.kind() === DART_KINDS.unconditionalAssignableSelector);
            if (!inner) {
                return undefined;
            }
            return inner
                .children()
                .find((c) => c.kind() === DART_KINDS.identifier)
                ?.text();
        };

        /** Is `node` an access-selector (`.method` lookup, no args)? */
        const isAccessSelector = (node: SgNode): boolean => {
            const k = node.kind();
            if (k === DART_KINDS.unconditionalAssignableSelector) {
                return true;
            }
            if (k !== DART_KINDS.selector) {
                return false;
            }
            const hasArgs = node.children().some((c) => c.kind() === DART_KINDS.argumentPart);
            const hasAccess = node.children().some((c) => c.kind() === DART_KINDS.unconditionalAssignableSelector);
            return hasAccess && !hasArgs;
        };

        for (const callSel of root.findAll({ rule: { kind: DART_KINDS.selector } })) {
            const hasArgs = callSel.children().some((c) => c.kind() === DART_KINDS.argumentPart);
            if (!hasArgs) {
                continue;
            }

            const prev = callSel.prev();
            if (!prev) {
                continue;
            }

            let callName: string | undefined;
            let receiverKind: 'this' | 'super' | 'other' | 'none' = 'none';

            if (isAccessSelector(prev)) {
                // `receiver.method(args)` — callee name comes from the access selector.
                callName = nameFromAccess(prev);
                const beforeAccess = prev.prev();
                if (beforeAccess) {
                    const bk = beforeAccess.kind();
                    if (bk === DART_KINDS.this) {
                        receiverKind = 'this';
                    } else if (bk === DART_KINDS.super) {
                        receiverKind = 'super';
                    } else {
                        receiverKind = 'other';
                    }
                }
            } else if (prev.kind() === DART_KINDS.identifier) {
                // `bare(args)` — the identifier is the callee.
                callName = prev.text();
            } else if (prev.kind() === DART_KINDS.typeIdentifier) {
                // `Foo(args)` where the grammar tagged `Foo` as a type — an
                // implicit-`new` constructor call (Dart drops `new`).
                callName = prev.text();
            } else {
                // Chained `.a().b()` — the inner call was already captured via
                // its own access-selector. Skip the outer `(...)` here.
                continue;
            }

            // Noise is NOT filtered here — the resolver applies it after the
            // receiver-type tier so user-domain calls survive to be resolved.
            if (!callName) {
                continue;
            }

            let resolveInClass: string | undefined;
            if (receiverKind === 'this') {
                const classNode = findEnclosingClass(callSel);
                resolveInClass = classNode ? dartName(classNode) : undefined;
            } else if (receiverKind === 'super') {
                const classNode = findEnclosingClass(callSel);
                if (classNode) {
                    resolveInClass = getParentClass(classNode);
                }
            }

            // Line/column point at the argument selector (`(args)`) rather
            // than the method name — that matches what the receiver-type
            // inference pass keys on below.
            // Dart drops `new`, so a bare PascalCase call (`Foo(...)`, no
            // receiver) is a constructor invocation — types are PascalCase,
            // functions camelCase. Tag it so the constructor tier resolves to
            // the class node rather than colliding with the same-named
            // constructor at the ambiguous tier.
            const isConstruction = receiverKind === 'none' && !resolveInClass && /^[A-Z][A-Za-z0-9_$]*$/.test(callName);

            const r = callSel.range().start;
            calls.push({
                source: fp,
                callName,
                line: r.line,
                column: r.column,
                ...(resolveInClass ? { resolveInClass } : {}),
                ...(isConstruction ? { isConstruction: true } : {}),
            });
        }
    },
};

// Receiver-type inference for Dart.
//
// Collects `Foo x = ...` / `Foo x = new Foo()` / `var x = Foo()` bindings via
// `initialized_variable_definition` nodes, then attaches the resulting type
// name to the `x.method(...)` call site by keying on the call-selector's
// line/column (matching what the walk-based `extractCalls` above records).
function extractReceiverTypesDart(root: SgNode, fp: string): ReceiverTypeMap {
    const out: ReceiverTypeMap = new Map();
    const bindings = new Map<string, string>();

    for (const ivd of root.findAll({ rule: { kind: DART_KINDS.initializedVariableDefinition } })) {
        const childs = ivd.children();

        // Variable name is the first `identifier` child that isn't the RHS.
        // Dart places the declared type (`type_identifier`) or `inferred_type`
        // before the name, then `=`, then the initializer.
        const eqIdx = childs.findIndex((c) => c.kind() === DART_KINDS.eq);
        if (eqIdx < 0) {
            continue;
        }
        const lhs = childs.slice(0, eqIdx);
        const rhs = childs.slice(eqIdx + 1);

        const declaredType = lhs.find((c) => c.kind() === DART_KINDS.typeIdentifier)?.text();
        const nameNode = lhs.find((c) => c.kind() === DART_KINDS.identifier);
        const name = nameNode?.text();
        if (!name) {
            continue;
        }

        let typeName: string | undefined;
        if (declaredType) {
            typeName = declaredType;
        } else {
            // `var x = Foo(...)` — infer from the constructor call on the RHS.
            // RHS shape: `identifier[Foo]` + `selector[(args)]`  OR
            //            `new_expression` wrapping `type_identifier[Foo]`.
            const newExpr = rhs.find((c) => c.kind() === DART_KINDS.newExpression);
            if (newExpr) {
                typeName = newExpr
                    .children()
                    .find((c) => c.kind() === DART_KINDS.typeIdentifier)
                    ?.text();
            } else {
                const ctorId = rhs.find((c) => c.kind() === DART_KINDS.identifier);
                const nextIsCall = rhs.some(
                    (c) =>
                        c.kind() === DART_KINDS.selector &&
                        c.children().some((cc) => cc.kind() === DART_KINDS.argumentPart),
                );
                if (ctorId && nextIsCall) {
                    const t = ctorId.text();
                    // Treat as a constructor only when the identifier looks
                    // like a type name (starts uppercase). Lowercase factory
                    // functions (e.g. `makeFoo()`) can't be resolved without
                    // cross-file knowledge, so we skip them.
                    if (t.length > 0 && t[0] === t[0].toUpperCase()) {
                        typeName = t;
                    }
                }
            }
        }

        if (typeName) {
            bindings.set(name, typeName);
        }
    }

    // Function/method parameters with explicit types — `void handle(Repo repo)` —
    // become bindings inside the body. Dart tree-sitter exposes parameters as
    // `formal_parameter_list > normal_formal_parameter` nodes.
    for (const fnList of root.findAll({ rule: { kind: DART_KINDS.formalParameterList } })) {
        for (const p of fnList.children()) {
            // NOTE: the grammar wraps optional/named params in
            // `optional_formal_parameters` (plural), so typed optional params
            // aren't reached by the `formal_parameter` suffix match here — a
            // known seeding gap tracked separately, not changed by this pass.
            if (!String(p.kind()).endsWith(DART_FORMAL_PARAMETER_SUFFIX)) {
                continue;
            }
            const childs = p.children();
            const typeNode = childs.find((c) => c.kind() === DART_KINDS.typeIdentifier);
            const idents = childs.filter((c) => c.kind() === DART_KINDS.identifier);
            const name = idents[idents.length - 1]?.text();
            if (!name || !typeNode) {
                continue;
            }
            bindings.set(name, typeNode.text());
        }
    }

    // Cross-reference each receiver-qualified call site with its binding.
    // The call-extractor records location at the argument selector's start,
    // so we scan the same shape here to stay in sync.
    for (const callSel of root.findAll({ rule: { kind: DART_KINDS.selector } })) {
        if (!callSel.children().some((c) => c.kind() === DART_KINDS.argumentPart)) {
            continue;
        }
        const accessor = callSel.prev();
        if (!accessor) {
            continue;
        }
        // Only `selector[.method]` (not `unconditional_assignable_selector` — that
        // path is reserved for `super.method` which doesn't bind to a local).
        if (accessor.kind() !== DART_KINDS.selector) {
            continue;
        }
        if (!accessor.children().some((c) => c.kind() === DART_KINDS.unconditionalAssignableSelector)) {
            continue;
        }
        const receiver = accessor.prev();
        if (!receiver || receiver.kind() !== DART_KINDS.identifier) {
            continue;
        }
        const receiverText = receiver.text();
        let typeName = bindings.get(receiverText);
        // Static method call heuristic: PascalCase receiver = class reference.
        if (!typeName && /^[A-Z][A-Za-z0-9_]*$/.test(receiverText)) {
            typeName = receiverText;
        }
        if (!typeName) {
            continue;
        }
        const r = callSel.range().start;
        out.set(locationKey(fp, r.line, r.column), typeName);
    }

    return out;
}

registerExtractor('dart', dartExtractors);
registerReceiverTypes('dart', extractReceiverTypesDart);

// Capabilities: async/await + Futures, metadata annotations (`@override`),
// try/catch exceptions, static+sound null-safe types, nominal interfaces.
registerCapabilities('dart', {
    hasAsync: true,
    hasDecorators: true,
    hasExceptions: true,
    hasStaticTypes: true,
    interfaceKind: 'nominal',
});
