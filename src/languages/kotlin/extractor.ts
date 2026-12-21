import type { SgNode } from '@ast-grep/napi';
import type { RawCallSite } from '../../graph/types';
import { type CallExtractionConfig, extractCalls } from '../../shared/extract-calls';
import { registerCapabilities } from '../capabilities';
import { computeCyclomatic } from '../complexity';
import { registerDIHeuristics, registerExtractor, registerReceiverTypes } from '../engine';
import { locationKey, type ReceiverTypeMap } from '../receiver-types';
import {
    computeContentHash,
    emptyResult,
    extractDecorators,
    extractModifiers,
    hasTestAnnotation,
    isExported,
    isTestByNaming,
    nodeRange,
    stripImportKeyword,
    leadingStartLine,
} from '../shared';
import type { ExtractionResult, LanguageExtractors } from '../spec';
import { KOTLIN_KINDS } from './kinds';

// Branch kinds for Kotlin cyclomatic complexity.
// `when_entry` is the case-arm kind (skip outer `when_expression`).
// `if_expression` alone covers `else if` (nested if_expression in alternative).
// Kotlin uses `catch_block` (not `catch_clause`).
const KOTLIN_BRANCH_KINDS = [
    KOTLIN_KINDS.ifExpression,
    KOTLIN_KINDS.forStatement,
    KOTLIN_KINDS.whileStatement,
    KOTLIN_KINDS.doWhileStatement,
    KOTLIN_KINDS.whenEntry,
    KOTLIN_KINDS.catchBlock,
] as const;

// ---------------------------------------------------------------------------
// DI annotation helpers
// ---------------------------------------------------------------------------

const DI_ANNOTATION_NAMES = new Set(['Inject', 'Autowired', 'Resource']);

// Class-level annotations that mark a Kotlin type as a managed bean. Each of
// these triggers the same single-primary-ctor implicit injection rule we use
// for Java Spring 4.3+ — when the class is annotated, every val/var primary
// ctor param is auto-injected. Covers Spring (Kotlin reuses Java's stereotype
// annotations directly), Jakarta CDI, Dagger/Hilt module entry points, and
// Micronaut. Koin doesn't annotate classes (DI lives in module DSL), so for
// Koin we fall through to the val/var-class-parameter heuristic below.
const KOTLIN_DI_STEREOTYPE_NAMES = new Set([
    // Spring (Kotlin reuses Java annotations directly)
    'Service',
    'Component',
    'Repository',
    'Controller',
    'RestController',
    'Configuration',
    // Hilt / Dagger
    'AndroidEntryPoint',
    'HiltAndroidApp',
    'HiltViewModel',
    'HiltWorker',
    'Module',
    // Jakarta CDI
    'ApplicationScoped',
    'RequestScoped',
    'SessionScoped',
    'Dependent',
    // Micronaut
    'Singleton',
    'Prototype',
    'Context',
]);

function annotationLastSegment(c: SgNode): string {
    const head = c.text().split('(')[0].trim().replace(/^@/, '');
    return head.split('.').pop() ?? '';
}

function hasKotlinAnnotationFrom(modifiersNode: SgNode | undefined, names: ReadonlySet<string>): boolean {
    if (!modifiersNode) {
        return false;
    }
    for (const c of modifiersNode.children()) {
        if (c.kind() !== KOTLIN_KINDS.annotation) {
            continue;
        }
        if (names.has(annotationLastSegment(c))) {
            return true;
        }
    }
    return false;
}

function hasKotlinDIAnnotation(modifiersNode: SgNode | undefined): boolean {
    return hasKotlinAnnotationFrom(modifiersNode, DI_ANNOTATION_NAMES);
}

function hasKotlinStereotypeAnnotation(modifiersNode: SgNode | undefined): boolean {
    return hasKotlinAnnotationFrom(modifiersNode, KOTLIN_DI_STEREOTYPE_NAMES);
}

/**
 * Test whether a Kotlin `class_parameter` node carries `val` or `var` —
 * meaning it doubles as a property and is accessible from method bodies.
 * Plain `(repo: Repo)` (no val/var) is ctor-local and is intentionally
 * excluded from DI bindings.
 */
function isKotlinPropertyClassParameter(cp: SgNode): boolean {
    return cp.children().some((c) => c.kind() === KOTLIN_KINDS.bindingPatternKind);
}

/**
 * Find the user_type node carrying the parameter's declared type. Walks
 * children directly so generic types like `List<Foo>` are surfaced; the
 * inner `type_identifier` is preferred when present.
 */
function kotlinParamTypeName(cp: SgNode): string | undefined {
    const userType = cp.children().find((c) => c.kind() === KOTLIN_KINDS.userType);
    if (!userType) {
        return undefined;
    }
    const ti = userType.children().find((c) => c.kind() === KOTLIN_KINDS.typeIdentifier);
    return ti?.text() ?? userType.text();
}

/**
 * From a callee like `repo.find` or `this.repo.find`, return the receiver
 * field name (`repo`). Returns undefined for chains deeper than two hops
 * (e.g., `a.b.c.d`) or bare identifiers (`foo`). The resolver only routes
 * through DI when the field is actually in the diMap, so non-DI receivers
 * fall through to other tiers.
 */
function kotlinDiFieldFromCallee(callee: string): string | undefined {
    const parts = callee.split('.');
    if (parts.length === 2 && parts[0]) {
        return parts[0];
    }
    if (parts.length === 3 && parts[0] === 'this' && parts[1]) {
        return parts[1];
    }
    return undefined;
}

// ---------------------------------------------------------------------------
// Kotlin disambiguation helpers
// ---------------------------------------------------------------------------

/**
 * Determine whether a Kotlin `class_declaration` node is a class, interface, or enum.
 * In Kotlin's tree-sitter grammar, all three share the `class_declaration` kind
 * and are distinguished by the presence of `interface` or `enum` child tokens.
 */
function kotlinClassKind(node: SgNode): 'class' | 'interface' | 'enum' {
    const children = node.children();
    if (children.some((c) => c.kind() === KOTLIN_KINDS.interfaceKeyword)) {
        return 'interface';
    }
    if (children.some((c) => c.kind() === KOTLIN_KINDS.enumKeyword)) {
        return 'enum';
    }
    return 'class';
}

/**
 * Get the name for a Kotlin `class_declaration` or `object_declaration` node.
 * Kotlin's tree-sitter grammar does not expose `field('name')` -- the name
 * lives in a `type_identifier` child node instead.
 */
function kotlinTypeName(node: SgNode): string | undefined {
    return node
        .children()
        .find((c) => c.kind() === KOTLIN_KINDS.typeIdentifier)
        ?.text();
}

/**
 * Get the name for a Kotlin `function_declaration` node.
 * The function name is a `simple_identifier` child (not exposed via `field('name')`).
 */
function kotlinFuncName(node: SgNode): string | undefined {
    return node
        .children()
        .find((c) => c.kind() === KOTLIN_KINDS.simpleIdentifier)
        ?.text();
}

/**
 * Detect Kotlin extension function: `fun Foo.bar(): T = ...` carries a
 * `user_type` child BEFORE the function-name `simple_identifier`. Returns
 * the receiver type name (e.g. 'Foo'). For non-extension functions returns
 * `undefined`.
 *
 * Without this, every extension function is treated as a top-level
 * function with no className — calls to `foo.bar()` where foo: Foo can't
 * resolve to `Foo.bar` at the receiver tier. This is the dominant pattern
 * in kotlinx.coroutines, Compose, and Spring Kotlin DSL.
 */
function kotlinExtensionReceiver(node: SgNode): string | undefined {
    const children = node.children();
    const nameIdx = children.findIndex((c) => c.kind() === KOTLIN_KINDS.simpleIdentifier);
    if (nameIdx < 0) {
        return undefined;
    }
    for (let i = 0; i < nameIdx; i++) {
        if (children[i].kind() === KOTLIN_KINDS.userType) {
            const typeId = children[i].children().find((c) => c.kind() === KOTLIN_KINDS.typeIdentifier);
            return typeId?.text() ?? children[i].text();
        }
    }
    return undefined;
}

// ---------------------------------------------------------------------------
// Heritage helpers
// ---------------------------------------------------------------------------

function kotlinExtends(node: SgNode): string | undefined {
    const delegations = node.children().filter((c: SgNode) => c.kind() === KOTLIN_KINDS.delegationSpecifier);
    for (const d of delegations) {
        const ctorInvocation = d.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.constructorInvocation);
        if (ctorInvocation) {
            const userType = ctorInvocation.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.userType);
            const typeId = userType?.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.typeIdentifier);
            if (typeId) {
                return typeId.text();
            }
        }
    }
    return undefined;
}

function kotlinImplements(node: SgNode): string[] {
    const delegations = node.children().filter((c: SgNode) => c.kind() === KOTLIN_KINDS.delegationSpecifier);
    const interfaces: string[] = [];
    for (const d of delegations) {
        const hasCtorInvocation = d.children().some((c: SgNode) => c.kind() === KOTLIN_KINDS.constructorInvocation);
        if (!hasCtorInvocation) {
            const userType = d.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.userType);
            const typeId = userType?.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.typeIdentifier);
            if (typeId) {
                interfaces.push(typeId.text());
            }
        }
    }
    return interfaces;
}

// ---------------------------------------------------------------------------
// Import extraction helpers
// ---------------------------------------------------------------------------

// Kotlin `import_header` wraps the dotted path in a single `identifier` child
// (`import foo.bar.Baz` → identifier "foo.bar.Baz"); aliases add an
// `import_alias > type_identifier`. The first matching child carries the path.
function extractImportModule(node: SgNode): string {
    for (const child of node.children()) {
        if (child.kind() === KOTLIN_KINDS.identifier || child.kind() === KOTLIN_KINDS.typeIdentifier) {
            return child.text();
        }
    }

    return stripImportKeyword(node);
}

function extractImportNames(node: SgNode): string[] {
    const names: string[] = [];
    for (const child of node.children()) {
        const ck = child.kind();
        if (ck === KOTLIN_KINDS.identifier || ck === KOTLIN_KINDS.typeIdentifier) {
            names.push(child.text());
        }
    }
    return names;
}

// ---------------------------------------------------------------------------
// Test detection config
// ---------------------------------------------------------------------------

const FILE_PATTERNS = [/test/i];
const FUNC_PATTERNS = [/^test/i];
const ANNOTATION_KIND = KOTLIN_KINDS.annotation;
const ANNOTATION_NAMES = ['Test', 'ParameterizedTest'];

// ---------------------------------------------------------------------------
// Kotlin-specific helpers for new fields
// ---------------------------------------------------------------------------

/** Kotlin is public by default — exported unless private/protected/internal modifier is present. */
const kotlinExportRules = {
    customCheck: (_name: string, node: SgNode) => {
        const mods = extractModifiers(node);
        if (mods.includes('private') || mods.includes('protected') || mods.includes('internal')) {
            return false;
        }
        return true;
    },
};

/** Check if a Kotlin function has `suspend` modifier. */
function kotlinIsAsync(node: SgNode): boolean {
    const mods = extractModifiers(node);
    return mods.includes('suspend');
}

/** Extract throws from Kotlin `@Throws(...)` annotation. */
function kotlinThrows(node: SgNode): string[] {
    const decorators = extractDecorators(node, [KOTLIN_KINDS.annotation]);
    const throws: string[] = [];
    for (const d of decorators) {
        const match = d.match(/@Throws\(([^)]+)\)/);
        if (match) {
            const types = match[1]
                .split(',')
                .map((t) => t.replace(/::class/g, '').trim())
                .filter(Boolean);
            throws.push(...types);
        }
    }
    return throws;
}

// ---------------------------------------------------------------------------
// Kotlin extractor
// ---------------------------------------------------------------------------

export const kotlinExtractors: LanguageExtractors = {
    extract(root: SgNode, fp: string): ExtractionResult {
        const result = emptyResult();

        // ── Classes (class_declaration where kind is 'class') ────────────
        for (const node of root.findAll({ rule: { kind: KOTLIN_KINDS.classDeclaration } })) {
            const ktKind = kotlinClassKind(node);
            if (ktKind !== 'class') {
                continue;
            }
            const name = kotlinTypeName(node);
            if (!name) {
                continue;
            }

            let extendsVal = '';
            const raw = kotlinExtends(node);
            if (typeof raw === 'string') {
                extendsVal = raw;
            }

            let implementsVal: string[] = [];
            const rawImpl = kotlinImplements(node);
            if (Array.isArray(rawImpl)) {
                implementsVal = rawImpl;
            }

            const classModifiers = extractModifiers(node);
            const range = nodeRange(node);

            result.classes.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                extends: extendsVal,
                implements: implementsVal,
                ast_kind: String(node.kind()),
                modifiers: classModifiers,
                content_hash: computeContentHash(node.text()),
                is_exported: isExported(name, node, kotlinExportRules),
                decorators: extractDecorators(node, [KOTLIN_KINDS.annotation]),
            });

            // Synthesize a Constructor node for the primary constructor when the
            // class body runs initialization calls — property initializers
            // (`val x = helper()`) or `init { … }` blocks. Those calls execute at
            // construction time but sit outside any function node, so without a
            // constructor to own them the builder drops them (no enclosing
            // function) and the instantiator never reaches them in the blast
            // radius. Spanning the class range lets those body-level calls
            // attribute here while real methods (higher line_start) still win.
            const classBody = node.children().find((c) => c.kind() === KOTLIN_KINDS.classBody);
            const initHost = classBody
                ?.children()
                .find(
                    (c) =>
                        (c.kind() === KOTLIN_KINDS.anonymousInitializer ||
                            c.kind() === KOTLIN_KINDS.propertyDeclaration) &&
                        c.findAll({ rule: { kind: KOTLIN_KINDS.callExpression } }).length > 0,
                );
            if (initHost) {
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
                    is_exported: isExported(name, node, kotlinExportRules),
                    is_async: false,
                    decorators: [],
                    throws: [],
                    complexity: 1,
                });
            }
        }

        // ── Classes (object_declaration) ────────────────────────────────
        for (const node of root.findAll({ rule: { kind: KOTLIN_KINDS.objectDeclaration } })) {
            const name = kotlinTypeName(node);
            if (!name) {
                continue;
            }

            let extendsVal = '';
            const raw = kotlinExtends(node);
            if (typeof raw === 'string') {
                extendsVal = raw;
            }

            let implementsVal: string[] = [];
            const rawImpl = kotlinImplements(node);
            if (Array.isArray(rawImpl)) {
                implementsVal = rawImpl;
            }

            const classModifiers = extractModifiers(node);
            const range = nodeRange(node);

            result.classes.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                extends: extendsVal,
                implements: implementsVal,
                ast_kind: String(node.kind()),
                modifiers: classModifiers,
                content_hash: computeContentHash(node.text()),
                is_exported: isExported(name, node, kotlinExportRules),
                decorators: extractDecorators(node, [KOTLIN_KINDS.annotation]),
            });
        }

        // ── Interfaces (class_declaration where kind is 'interface') ────
        for (const node of root.findAll({ rule: { kind: KOTLIN_KINDS.classDeclaration } })) {
            const ktKind = kotlinClassKind(node);
            if (ktKind !== 'interface') {
                continue;
            }
            const name = kotlinTypeName(node);
            if (!name) {
                continue;
            }

            const range = nodeRange(node);
            result.interfaces.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                methods: [],
                ast_kind: String(node.kind()),
                content_hash: computeContentHash(node.text()),
                is_exported: isExported(name, node, kotlinExportRules),
            });
        }

        // ── Enums (class_declaration where kind is 'enum') ──────────────
        for (const node of root.findAll({ rule: { kind: KOTLIN_KINDS.classDeclaration } })) {
            const ktKind = kotlinClassKind(node);
            if (ktKind !== 'enum') {
                continue;
            }
            const name = kotlinTypeName(node);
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
                is_exported: isExported(name, node, kotlinExportRules),
            });
        }

        // ── Functions / Methods ─────────────────────────────────────────
        for (const node of root.findAll({ rule: { kind: KOTLIN_KINDS.functionDeclaration } })) {
            const name = kotlinFuncName(node);
            if (!name) {
                continue;
            }

            let className = '';
            const classAncestor = node.ancestors().find((a: SgNode) => {
                const k = String(a.kind());
                return k === KOTLIN_KINDS.classDeclaration || k === KOTLIN_KINDS.objectDeclaration;
            });
            if (classAncestor) {
                className = kotlinTypeName(classAncestor) || '';
            }
            // Extension function — `fun Foo.bar()` is semantically a method on
            // Foo even though it's syntactically top-level. Set className to
            // the receiver type so the symbol table indexes it as `Foo.bar`,
            // enabling receiver-tier resolution at call sites.
            if (!className) {
                const ext = kotlinExtensionReceiver(node);
                if (ext) {
                    className = ext;
                }
            }

            const kind: 'Function' | 'Method' | 'Constructor' = className ? 'Method' : 'Function';

            // Test detection
            const isTest =
                isTestByNaming(fp, name, FILE_PATTERNS, FUNC_PATTERNS, 'or') ||
                hasTestAnnotation(node, ANNOTATION_KIND, ANNOTATION_NAMES);

            const funcModifiers = extractModifiers(node);
            const range = nodeRange(node);

            // Kotlin tree-sitter doesn't expose `return_type` as a field. The
            // declared return type appears as a `user_type` (or `nullable_type`)
            // child after the `:` token, before the function_body. Find by
            // structural walk.
            let returnType = '';
            const fnKids = node.children();
            const colonIdx = fnKids.findIndex((c) => c.kind() === KOTLIN_KINDS.colon);
            if (colonIdx >= 0) {
                for (let i = colonIdx + 1; i < fnKids.length; i++) {
                    const k = fnKids[i].kind();
                    if (
                        k === KOTLIN_KINDS.userType ||
                        k === KOTLIN_KINDS.nullableType ||
                        k === KOTLIN_KINDS.functionType
                    ) {
                        returnType = fnKids[i].text();
                        break;
                    }
                    if (k === KOTLIN_KINDS.functionBody || k === KOTLIN_KINDS.eq) {
                        break;
                    }
                }
            }
            // Kotlin tree-sitter exposes parameters as a `function_value_parameters`
            // child, NOT via `field('parameters')`. Without this, every Kotlin
            // function had params='()' regardless of actual signature.
            const paramsNode = node.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.functionValueParameters);
            result.functions.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                params: paramsNode?.text() || '()',
                returnType,
                kind,
                ast_kind: String(node.kind()),
                className,
                modifiers: funcModifiers,
                content_hash: computeContentHash(node.text()),
                isTest,
                is_exported: isExported(name, node, kotlinExportRules),
                is_async: kotlinIsAsync(node),
                decorators: extractDecorators(node, [KOTLIN_KINDS.annotation]),
                throws: kotlinThrows(node),
                leading_line_start: leadingStartLine(node),
                complexity: computeCyclomatic(node, KOTLIN_BRANCH_KINDS),
            });
        }

        // ── DI: @Inject on properties and primary constructor ────────────
        // Property injection: `@Inject lateinit var foo: T` → diMap[foo] = T
        for (const pd of root.findAll({ rule: { kind: KOTLIN_KINDS.propertyDeclaration } })) {
            const mods = pd.children().find((c) => c.kind() === KOTLIN_KINDS.modifiers);
            if (!hasKotlinDIAnnotation(mods)) {
                continue;
            }
            const varDecl = pd.children().find((c) => c.kind() === KOTLIN_KINDS.variableDeclaration);
            if (!varDecl) {
                continue;
            }
            const name = varDecl
                .children()
                .find((c) => c.kind() === KOTLIN_KINDS.simpleIdentifier)
                ?.text();
            const type = varDecl
                .children()
                .find((c) => c.kind() === KOTLIN_KINDS.userType)
                ?.text();
            if (name && type) {
                result.diEntries.push({ fieldName: name, typeName: type });
            }
        }

        // Constructor injection: covers three patterns with one walk:
        //   1. Explicit `@Inject constructor(...)` (Hilt/Dagger).
        //   2. Class-level stereotype annotation (`@Service`, `@HiltViewModel`,
        //      `@Singleton`, …) on a class with a single primary ctor — Spring
        //      Kotlin and Hilt's dominant pattern.
        //   3. Bare `val`/`var` class params — the standard Kotlin idiom.
        //      In Kotlin a class_parameter with val/var doubles as a property,
        //      so it's accessible from any method body; safe to bind even
        //      without DI annotations (mirrors Java's "all bare typed fields"
        //      decision in commit 1e9bb8d). Catches Koin and manual ctor DI.
        // Params WITHOUT val/var are ctor-local and intentionally skipped —
        // they cannot be referenced from method bodies, so adding them as DI
        // bindings would introduce false positives.
        for (const pc of root.findAll({ rule: { kind: KOTLIN_KINDS.primaryConstructor } })) {
            const ctorMods = pc.children().find((c) => c.kind() === KOTLIN_KINDS.modifiers);
            const explicitDI = hasKotlinDIAnnotation(ctorMods);
            // Stereotype check — walk to enclosing class and check its modifiers.
            let stereotypeDI = false;
            if (!explicitDI) {
                const enclosingClass = pc.ancestors().find((a) => {
                    const k = String(a.kind());
                    return k === KOTLIN_KINDS.classDeclaration || k === KOTLIN_KINDS.objectDeclaration;
                });
                if (enclosingClass) {
                    const classMods = enclosingClass.children().find((c) => c.kind() === KOTLIN_KINDS.modifiers);
                    stereotypeDI = hasKotlinStereotypeAnnotation(classMods);
                }
            }
            for (const cp of pc.children()) {
                if (cp.kind() !== KOTLIN_KINDS.classParameter) {
                    continue;
                }
                // val/var is always sufficient on its own; explicit/stereotype
                // gates only matter for params without val/var (rare in practice).
                if (!explicitDI && !stereotypeDI && !isKotlinPropertyClassParameter(cp)) {
                    continue;
                }
                const name = cp
                    .children()
                    .find((c) => c.kind() === KOTLIN_KINDS.simpleIdentifier)
                    ?.text();
                const typeName = kotlinParamTypeName(cp);
                if (name && typeName) {
                    result.diEntries.push({ fieldName: name, typeName });
                }
            }
        }

        // ── Imports ─────────────────────────────────────────────────────
        for (const node of root.findAll({ rule: { kind: KOTLIN_KINDS.importHeader } })) {
            const module = extractImportModule(node);
            if (!module) {
                continue;
            }
            result.imports.push({
                module,
                line: node.range().start.line,
                names: extractImportNames(node),
                lang: 'kotlin',
            });
        }

        return result;
    },

    extractCalls(root: SgNode, fp: string, calls: RawCallSite[]): void {
        const findEnclosingClass = (node: SgNode): SgNode | null => {
            return node.ancestors().find((a) => String(a.kind()).includes('class')) ?? null;
        };

        const config: CallExtractionConfig = {
            selfPrefixes: ['this.'],
            superPrefixes: ['super.'],
            findEnclosingClass,
            getParentClass: (classNode) => {
                const delegations = classNode.children().filter((c) => c.kind() === KOTLIN_KINDS.delegationSpecifier);
                for (const d of delegations) {
                    const ctorInvocation = d.children().find((c) => c.kind() === KOTLIN_KINDS.constructorInvocation);
                    if (ctorInvocation) {
                        const userType = ctorInvocation.children().find((c) => c.kind() === KOTLIN_KINDS.userType);
                        return userType
                            ?.children()
                            .find((c) => c.kind() === KOTLIN_KINDS.typeIdentifier)
                            ?.text();
                    }
                }
                return undefined;
            },
            extractDiField: kotlinDiFieldFromCallee,
        };
        extractCalls(root, fp, config, calls);
    },
};

// Receiver-type inference: `val x = Foo()` (constructor-like call),
// `val x: Foo = ...` (explicit type annotation).
function extractReceiverTypesKotlin(root: SgNode, fp: string): ReceiverTypeMap {
    const out: ReceiverTypeMap = new Map();
    const bindings = new Map<string, string>();
    for (const pd of root.findAll({ rule: { kind: KOTLIN_KINDS.propertyDeclaration } })) {
        const varDecl = pd.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.variableDeclaration);
        const name = varDecl
            ?.children()
            .find((c: SgNode) => c.kind() === KOTLIN_KINDS.simpleIdentifier)
            ?.text();
        if (!name) {
            continue;
        }
        // Explicit type annotation: `val y: Bar` — user_type inside variable_declaration.
        const userType = varDecl
            ?.children()
            .find((c: SgNode) => c.kind() === KOTLIN_KINDS.userType)
            ?.text();
        let typeName: string | undefined = userType;
        let callFnText: string | undefined;
        if (!typeName) {
            // Constructor-like call on RHS: `val x = Foo()` → call_expression with simple_identifier function.
            const call = pd.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.callExpression);
            const fnId = call?.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.simpleIdentifier);
            if (fnId) {
                callFnText = fnId.text();
                if (/^[A-Z]/.test(callFnText)) {
                    typeName = callFnText;
                }
            }
        }
        if (!typeName) {
            // Type cast: `val x = something() as Foo` — extract the type from the
            // `as_expression` (Kotlin tree-sitter exposes this as `infix_expression`
            // with `as` operator and a `user_type` child for the target).
            const asExpr = pd
                .children()
                .find(
                    (c: SgNode) => c.kind() === KOTLIN_KINDS.asExpression || c.kind() === KOTLIN_KINDS.infixExpression,
                );
            if (asExpr) {
                const ut = asExpr.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.userType);
                const ti = ut
                    ?.children()
                    .find(
                        (c: SgNode) =>
                            c.kind() === KOTLIN_KINDS.typeIdentifier || c.kind() === KOTLIN_KINDS.simpleIdentifier,
                    );
                if (ti) {
                    typeName = ti.text();
                }
            }
        }
        // Lowercase factory call: `val x = helper()` — emit a deferred
        // `@CALLEE:helper` marker. The resolver substitutes the callee's
        // return type at resolve time using the global returnTypes map.
        if (!typeName && callFnText && !/^[A-Z]/.test(callFnText)) {
            typeName = `@CALLEE:${callFnText}`;
        }
        if (typeName) {
            bindings.set(name, typeName);
        }
    }
    // Primary-ctor val/var class params seed bindings so bare `repo.find()`
    // inside method bodies resolves at the receiver tier (0.95). Without
    // this, every Kotlin class with the dominant `class Foo(val repo: Repo)`
    // shape was falling through to cascade for member calls on `repo`.
    for (const pc of root.findAll({ rule: { kind: KOTLIN_KINDS.primaryConstructor } })) {
        for (const cp of pc.children()) {
            if (cp.kind() !== KOTLIN_KINDS.classParameter) {
                continue;
            }
            if (!isKotlinPropertyClassParameter(cp)) {
                continue;
            }
            const name = cp
                .children()
                .find((c: SgNode) => c.kind() === KOTLIN_KINDS.simpleIdentifier)
                ?.text();
            const typeName = kotlinParamTypeName(cp);
            if (name && typeName) {
                bindings.set(name, typeName);
            }
        }
    }
    // Function/method parameters with explicit types — `fun handler(repo: Repo)` —
    // become bindings inside the body so `repo.find()` resolves at the receiver
    // tier. Kotlin's tree-sitter exposes these as `function_value_parameters >
    // parameter > [simple_identifier, user_type]`.
    for (const fn of root.findAll({ rule: { kind: KOTLIN_KINDS.functionDeclaration } })) {
        const params = fn.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.functionValueParameters);
        if (!params) {
            continue;
        }
        for (const p of params.children()) {
            if (p.kind() !== KOTLIN_KINDS.parameter) {
                continue;
            }
            const name = p
                .children()
                .find((c: SgNode) => c.kind() === KOTLIN_KINDS.simpleIdentifier)
                ?.text();
            const userType = p.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.userType);
            const typeName =
                userType
                    ?.children()
                    .find(
                        (c: SgNode) =>
                            c.kind() === KOTLIN_KINDS.typeIdentifier || c.kind() === KOTLIN_KINDS.simpleIdentifier,
                    )
                    ?.text() ?? userType?.text();
            if (name && typeName) {
                bindings.set(name, typeName);
            }
        }
    }
    for (const ce of root.findAll({ rule: { kind: KOTLIN_KINDS.callExpression } })) {
        const nav = ce.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.navigationExpression);
        if (!nav) {
            continue;
        }
        const base = nav.children().find((c: SgNode) => c.kind() === KOTLIN_KINDS.simpleIdentifier);
        if (!base) {
            continue;
        }
        const baseText = base.text();
        let typeName = bindings.get(baseText);
        // Static method call heuristic: PascalCase receiver = class/object reference.
        // `Logger.getLogger(...)` → receiverType='Logger'. Also covers Kotlin
        // `object Foo { fun bar() }` and companion objects (`Foo.bar()`).
        if (!typeName && /^[A-Z][A-Za-z0-9_]*$/.test(baseText)) {
            typeName = baseText;
        }
        if (!typeName) {
            continue;
        }
        const r = nav.range().end;
        out.set(locationKey(fp, r.line, r.column), typeName);
    }
    return out;
}

registerExtractor('kotlin', kotlinExtractors);
registerReceiverTypes('kotlin', extractReceiverTypesKotlin);

// Capabilities: suspend functions / coroutines (async), annotations, try/catch
// (all unchecked), static types, nominal interfaces. Mirrors Java profile.
registerCapabilities('kotlin', {
    hasAsync: true,
    hasDecorators: true,
    hasExceptions: true,
    hasStaticTypes: true,
    interfaceKind: 'nominal',
});

// DI heuristic: Kotlin reuses the Java/Spring convention.
function kotlinDiHeuristics(typeName: string): string[] {
    return [`${typeName}Impl`, `Default${typeName}`];
}

registerDIHeuristics('kotlin', kotlinDiHeuristics);
