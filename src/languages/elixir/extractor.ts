/**
 * Elixir AST extractor.
 *
 * Elixir's tree-sitter grammar represents everything as `call` nodes.
 * `defmodule`, `def`, `defp`, `use`, `alias`, `import` are all call nodes
 * distinguished by `field('target')?.text()`. Module attributes like
 * `@behaviour`, `@callback`, `@impl` are `unary_operator` nodes with `@`.
 *
 * Key mappings:
 *  - defmodule → class (or interface if module has @callback attributes)
 *  - def → public function/method (is_exported: true)
 *  - defp → private function/method (is_exported: false)
 *  - @behaviour → implements
 *  - use → heritage extends
 *  - alias/import/use → imports
 *  - @callback → interface method signatures
 */

import type { SgNode } from '@ast-grep/napi';
import type { RawCallSite } from '../../graph/types';
import { registerCapabilities } from '../capabilities';
import { registerExtractor, registerReceiverTypes } from '../engine';
import type { ReceiverTypeMap } from '../receiver-types';
import { computeContentHash, emptyResult, nodeRange, leadingStartLine } from '../shared';
import type { ExtractionResult, LanguageExtractors } from '../spec';
import { ELIXIR_FIELDS, ELIXIR_KINDS } from './kinds';

// ---------------------------------------------------------------------------
// Elixir-specific cyclomatic complexity
// ---------------------------------------------------------------------------

/**
 * Scalar-decision branching macros: each occurrence contributes exactly ONE
 * decision point (like a plain `if` in C-family languages). These are
 * counted at the `call` level.
 *
 * `if` / `unless` / `for` in Elixir wrap a single predicate; their `else`
 * (when present) is just the alternative arm of that single decision.
 */
const ELIXIR_SCALAR_BRANCH_CALLS: ReadonlySet<string> = new Set(['if', 'unless', 'for']);

/**
 * Multi-arm branching macros: the block itself is NOT a decision — each arm
 * (beyond the first) is. Elixir emits these as a `call` node whose
 * `do_block` contains one `stab_clause` per arm.
 *
 * We track the number of these blocks separately so we can subtract one
 * `stab_clause` per block (strict McCabe: an N-arm switch contributes N-1
 * decisions, since the first arm is the base case).
 */
const ELIXIR_MULTI_ARM_BRANCH_CALLS: ReadonlySet<string> = new Set(['case', 'cond', 'with', 'try']);

/**
 * Compute cyclomatic complexity for an Elixir `def`/`defp` node.
 *
 * Elixir's grammar is hostile to the generic kind-based helper: control-flow
 * macros are all emitted as `call` nodes with an `identifier` target (not
 * distinct node kinds). We walk the tree and compute:
 *
 *   complexity = 1
 *              + count(call-target in ELIXIR_SCALAR_BRANCH_CALLS)   // if/unless/for
 *              + max(0, count(stab_clause) - count(call-target in ELIXIR_MULTI_ARM_BRANCH_CALLS))
 *
 * The `stab_clause - multiArmBlockCount` term implements strict McCabe for
 * case/cond/with/try: an N-arm block has N `stab_clause` children but
 * contributes only N-1 decisions (the first arm is the base case). The
 * `max(0, ...)` guards against `stab_clause` nodes emitted outside a
 * case/cond/with/try (rare, possible via macros).
 *
 * NOTE: `else_block` is intentionally NOT counted. In Elixir's grammar, an
 * `if` / `unless` / `with` with an `else` emits BOTH a `call` node (targeting
 * `if`/`unless`/`with`) AND a named `else_block` child. Counting both would
 * double-count a single binary decision.
 */
function computeElixirComplexity(fn: SgNode): number {
    let scalarBranchCount = 0;
    let multiArmBlockCount = 0;
    let stabClauseCount = 0;

    const stack: SgNode[] = [fn];
    while (stack.length > 0) {
        const node = stack.pop()!;
        if (node.isNamed()) {
            const kind = String(node.kind());
            if (kind === ELIXIR_KINDS.call) {
                const target = node.field(ELIXIR_FIELDS.target)?.text();
                if (target && ELIXIR_SCALAR_BRANCH_CALLS.has(target)) {
                    scalarBranchCount++;
                } else if (target && ELIXIR_MULTI_ARM_BRANCH_CALLS.has(target)) {
                    multiArmBlockCount++;
                }
            } else if (kind === ELIXIR_KINDS.stabClause) {
                stabClauseCount++;
            }
        }

        for (const child of node.children()) {
            stack.push(child);
        }
    }

    const multiArmDecisions = Math.max(0, stabClauseCount - multiArmBlockCount);
    return 1 + scalarBranchCount + multiArmDecisions;
}

// ---------------------------------------------------------------------------
// AST helpers
// ---------------------------------------------------------------------------

/**
 * Check if a call node is a specific macro call (defmodule, def, defp, etc.).
 */
function _isCallTarget(node: SgNode, target: string): boolean {
    return node.kind() === ELIXIR_KINDS.call && node.field(ELIXIR_FIELDS.target)?.text() === target;
}

/**
 * Get the module name from a defmodule call node.
 * defmodule call → arguments → first alias child = module name.
 */
function getModuleName(defmoduleNode: SgNode): string | undefined {
    const args = defmoduleNode.children().find((c) => c.kind() === ELIXIR_KINDS.arguments);
    const aliasNode = args?.children().find((c) => c.kind() === ELIXIR_KINDS.alias);
    return aliasNode?.text();
}

/**
 * Extract function name and params from a def/defp call node.
 *
 * Structure: def call → arguments → first child is a call node (fn signature)
 *   → that call's target is the function name
 *   → that call's arguments are the params
 */
function getFunctionInfo(defNode: SgNode): { name: string; params: string } | undefined {
    const args = defNode.children().find((c) => c.kind() === ELIXIR_KINDS.arguments);
    if (!args) {
        return undefined;
    }

    const firstArg = args.children().find((c) => c.isNamed());
    if (!firstArg) {
        return undefined;
    }

    if (firstArg.kind() === ELIXIR_KINDS.call) {
        const fnName = firstArg.field(ELIXIR_FIELDS.target)?.text();
        if (!fnName) {
            return undefined;
        }

        const fnArgs = firstArg.children().find((c) => c.kind() === ELIXIR_KINDS.arguments);
        const params = fnArgs?.text() || '()';
        return { name: fnName, params };
    }

    // Guard-less function with no params: `def name, do: ...`
    if (firstArg.kind() === ELIXIR_KINDS.identifier) {
        return { name: firstArg.text(), params: '()' };
    }

    return undefined;
}

/**
 * Get the do_block from a call node (defmodule, def, defp).
 */
function getDoBlock(node: SgNode): SgNode | undefined {
    return node.children().find((c) => c.kind() === ELIXIR_KINDS.doBlock);
}

/**
 * Find the enclosing defmodule call for a given node.
 */
function findEnclosingModule(node: SgNode): SgNode | null {
    return (
        node
            .ancestors()
            .find((a) => a.kind() === ELIXIR_KINDS.call && a.field(ELIXIR_FIELDS.target)?.text() === 'defmodule') ??
        null
    );
}

/**
 * Collect all @behaviour and @callback attributes from a do_block.
 */
function collectModuleAttributes(doBlock: SgNode): {
    behaviours: string[];
    callbacks: string[];
    uses: string[];
} {
    const behaviours: string[] = [];
    const callbacks: string[] = [];
    const uses: string[] = [];

    for (const child of doBlock.children()) {
        if (child.kind() === ELIXIR_KINDS.unaryOperator) {
            const operand = child.field(ELIXIR_FIELDS.operand);
            if (!operand || operand.kind() !== ELIXIR_KINDS.call) {
                continue;
            }

            const attrName = operand.field(ELIXIR_FIELDS.target)?.text();
            const attrArgs = operand.children().find((c) => c.kind() === ELIXIR_KINDS.arguments);
            const firstArg = attrArgs?.children().find((c) => c.isNamed());
            const value = firstArg?.text() || '';

            if (attrName === 'behaviour' || attrName === 'behavior') {
                behaviours.push(value);
            } else if (attrName === 'callback') {
                // Extract callback name from the binary_operator (name(args) :: type)
                if (firstArg?.kind() === ELIXIR_KINDS.binaryOperator) {
                    const callNode = firstArg.children().find((c) => c.kind() === ELIXIR_KINDS.call);
                    const cbName = callNode?.field(ELIXIR_FIELDS.target)?.text();
                    if (cbName) {
                        callbacks.push(cbName);
                    }
                }
            }
        } else if (child.kind() === ELIXIR_KINDS.call && child.field(ELIXIR_FIELDS.target)?.text() === 'use') {
            const useArgs = child.children().find((c) => c.kind() === ELIXIR_KINDS.arguments);
            const aliasNode = useArgs?.children().find((c) => c.kind() === ELIXIR_KINDS.alias);
            if (aliasNode) {
                uses.push(aliasNode.text());
            }
        }
    }

    return { behaviours, callbacks, uses };
}

// ---------------------------------------------------------------------------
// Extractor implementation
// ---------------------------------------------------------------------------

const elixirExtractors: LanguageExtractors = {
    extract(rootNode: SgNode, _fp: string): ExtractionResult {
        const result = emptyResult();
        const allCalls = rootNode.findAll({ rule: { kind: ELIXIR_KINDS.call } });

        // ── Modules (defmodule) ──────────────────────────────────────────
        const defmoduleCalls = allCalls.filter((n) => n.field(ELIXIR_FIELDS.target)?.text() === 'defmodule');

        for (const node of defmoduleCalls) {
            const name = getModuleName(node);
            if (!name) {
                continue;
            }

            const doBlock = getDoBlock(node);
            const attrs = doBlock ? collectModuleAttributes(doBlock) : { behaviours: [], callbacks: [], uses: [] };
            const range = nodeRange(node);

            // If the module defines @callback attributes, it's an interface (behaviour)
            if (attrs.callbacks.length > 0) {
                result.interfaces.push({
                    name,
                    line_start: range.line_start,
                    line_end: range.line_end,
                    methods: attrs.callbacks,
                    ast_kind: 'call',
                    content_hash: computeContentHash(node.text()),
                    is_exported: true,
                });
            }

            // All modules are treated as classes
            // `use GenServer` is treated as extends (the first `use`).
            // `@behaviour X` is treated as implements.
            const extendsName = attrs.uses.length > 0 ? attrs.uses[0] : '';

            result.classes.push({
                name,
                line_start: range.line_start,
                line_end: range.line_end,
                extends: extendsName,
                implements: attrs.behaviours,
                modifiers: '',
                ast_kind: 'call',
                content_hash: computeContentHash(node.text()),
                is_exported: true, // Elixir modules are always public
                decorators: [],
            });
        }

        // ── Functions (def / defp) ───────────────────────────────────────
        const defCalls = allCalls.filter((n) => {
            const target = n.field(ELIXIR_FIELDS.target)?.text();
            return target === 'def' || target === 'defp';
        });

        for (const node of defCalls) {
            const target = node.field(ELIXIR_FIELDS.target)!.text();
            const isPublic = target === 'def';
            const fnInfo = getFunctionInfo(node);
            if (!fnInfo) {
                continue;
            }

            const range = nodeRange(node);
            const moduleNode = findEnclosingModule(node);
            const className = moduleNode ? getModuleName(moduleNode) || '' : '';

            // Check for @impl annotation on the preceding sibling
            const prevSiblings = node.prevAll();
            const _hasImpl = prevSiblings.some(
                (sib) =>
                    sib.kind() === ELIXIR_KINDS.unaryOperator &&
                    sib.field(ELIXIR_FIELDS.operand)?.field(ELIXIR_FIELDS.target)?.text() === 'impl',
            );

            // Test detection: function name starts with "test " or "test_"
            const isTest = /^test[\s_]/.test(fnInfo.name);

            result.functions.push({
                name: fnInfo.name,
                line_start: range.line_start,
                line_end: range.line_end,
                params: fnInfo.params,
                returnType: '', // Elixir has no static return types
                kind: className ? 'Method' : 'Function',
                className,
                modifiers: isPublic ? 'def' : 'defp',
                ast_kind: 'call',
                content_hash: computeContentHash(node.text()),
                isTest,
                is_exported: isPublic,
                is_async: false, // Elixir uses processes, not async/await
                decorators: [], // Elixir module attributes are not decorators
                throws: [], // No throw declarations
                leading_line_start: leadingStartLine(node),
                complexity: computeElixirComplexity(node),
            });
        }

        // ── ExUnit test macros ─────────────────────────────────────────
        // ExUnit tests: `test "description" do ... end`
        const testCalls = allCalls.filter((n) => n.field(ELIXIR_FIELDS.target)?.text() === 'test');
        for (const node of testCalls) {
            const args = node.children().find((c) => c.kind() === ELIXIR_KINDS.arguments);
            const strNode = args?.children().find((c) => c.kind() === ELIXIR_KINDS.string);
            if (!strNode) {
                continue;
            }

            // Extract the test description from the string (strip quotes)
            const rawText = strNode.text();
            const testName = `test ${rawText}`;

            const range = nodeRange(node);
            const moduleNode = findEnclosingModule(node);
            const className = moduleNode ? getModuleName(moduleNode) || '' : '';

            result.functions.push({
                name: testName,
                line_start: range.line_start,
                line_end: range.line_end,
                params: '()',
                returnType: '',
                kind: className ? 'Method' : 'Function',
                className,
                modifiers: 'def',
                ast_kind: 'call',
                content_hash: computeContentHash(node.text()),
                isTest: true,
                is_exported: false,
                is_async: false,
                decorators: [],
                throws: [],
                leading_line_start: leadingStartLine(node),
                complexity: computeElixirComplexity(node),
            });
        }

        // ── Imports (use / alias / import) ───────────────────────────────
        const importTargets = ['use', 'alias', 'import'];
        const importCalls = allCalls.filter((n) => {
            const target = n.field(ELIXIR_FIELDS.target)?.text();
            return target !== undefined && importTargets.includes(target);
        });

        for (const node of importCalls) {
            const _kind = node.field(ELIXIR_FIELDS.target)!.text();
            const args = node.children().find((c) => c.kind() === ELIXIR_KINDS.arguments);
            const aliasNode = args?.children().find((c) => c.kind() === ELIXIR_KINDS.alias);
            const modulePath = aliasNode?.text();
            if (!modulePath) {
                continue;
            }

            // Collect named imports (for `import Ecto.Query, only: [...]`)
            const names: string[] = [];
            const keywordsNode = args?.children().find((c) => c.kind() === ELIXIR_KINDS.keywords);
            if (keywordsNode) {
                // Extract function names from `only: [func1: arity, ...]`
                const pairs = keywordsNode.children().filter((c) => c.kind() === ELIXIR_KINDS.pair);
                for (const pair of pairs) {
                    const key = pair.children().find((c) => c.kind() === ELIXIR_KINDS.keyword);
                    if (key?.text()?.startsWith('only:')) {
                        const list = pair.children().find((c) => c.kind() === ELIXIR_KINDS.list);
                        if (list) {
                            for (const item of list.children()) {
                                if (item.kind() === ELIXIR_KINDS.keyword) {
                                    const fnName = item.text().replace(/:$/, '');
                                    if (fnName) {
                                        names.push(fnName);
                                    }
                                }
                            }
                        }
                    }
                }
            }

            result.imports.push({
                module: modulePath,
                line: node.range().start.line,
                names,
                lang: 'elixir',
            });
        }

        return result;
    },

    extractCalls(rootNode: SgNode, fp: string, calls: RawCallSite[]): void {
        const seenLines = new Set<string>();
        const allCalls = rootNode.findAll({ rule: { kind: ELIXIR_KINDS.call } });

        for (const node of allCalls) {
            const target = node.field(ELIXIR_FIELDS.target);
            if (!target) {
                continue;
            }

            const targetText = target.text();

            // Skip macro calls (defmodule, def, defp, use, alias, import, etc.)
            const macroKeywords = new Set([
                'defmodule',
                'def',
                'defp',
                'defmacro',
                'defmacrop',
                'defstruct',
                'defprotocol',
                'defimpl',
                'defdelegate',
                'defguard',
                'defguardp',
                'defexception',
                'defoverridable',
                'use',
                'alias',
                'import',
                'require',
                'if',
                'unless',
                'case',
                'cond',
                'with',
                'for',
                'raise',
                'throw',
                'try',
                'rescue',
                'catch',
                'after',
                'moduledoc',
                'doc',
                'spec',
                'callback',
                'behaviour',
                'behavior',
                'impl',
                'type',
                'typep',
                'opaque',
            ]);

            if (target.kind() === ELIXIR_KINDS.identifier) {
                if (macroKeywords.has(targetText)) {
                    continue;
                }

                // Regular function call. Noise is NOT filtered here — the
                // resolver applies it after the receiver-type tier so
                // user-domain calls survive to be resolved.
                const line = node.range().start.line;
                const key = `${targetText}:${line}`;
                if (seenLines.has(key)) {
                    continue;
                }
                seenLines.add(key);

                calls.push({
                    source: fp,
                    callName: targetText,
                    line,
                });
            } else if (target.kind() === ELIXIR_KINDS.dot) {
                // Dot call: Module.function(args) or var.function(args)
                const children = target.children().filter((c) => c.isNamed());
                if (children.length < 2) {
                    continue;
                }

                const methodNode = children[children.length - 1];
                const callName = methodNode.text();

                const line = node.range().start.line;
                const key = `${callName}:${line}`;
                if (seenLines.has(key)) {
                    continue;
                }
                seenLines.add(key);

                // Check if left side is an alias (module) vs identifier (variable)
                const receiver = children[0];
                let resolveInClass: string | undefined;
                if (receiver.kind() === ELIXIR_KINDS.alias) {
                    // Module call: Repo.get(...) → resolve in that module
                    resolveInClass = receiver.text();
                }

                calls.push({
                    source: fp,
                    callName,
                    line,
                    ...(resolveInClass ? { resolveInClass } : {}),
                });
            }
        }
    },
};

// Receiver-type inference: no-op.
//
// Elixir is dynamically typed with pattern-matched bindings — there's no
// notion of a variable "being of type Foo" in the surface syntax that we
// can scope-locally infer. Registering an empty map so the cascade falls
// back to name-based resolution with no regression.
function extractReceiverTypesElixir(_root: SgNode, _fp: string): ReceiverTypeMap {
    return new Map();
}

registerExtractor('elixir', elixirExtractors);
registerReceiverTypes('elixir', extractReceiverTypesElixir);

// Capabilities: Elixir runs on the BEAM — concurrency is via processes (Task,
// GenServer, `spawn`), NOT language-level async/await. Attributes/module
// directives (`@doc`, `@spec`, `use`) count as decorators. `try/rescue` exists
// but idiomatic Elixir returns `{:ok, _} | {:error, _}` tagged tuples, so we
// mark hasExceptions=false. Behaviours exist but protocol dispatch is
// typically duck-style.
registerCapabilities('elixir', {
    hasAsync: false,
    hasDecorators: true,
    hasExceptions: false,
    hasStaticTypes: false,
    interfaceKind: 'duck',
});
