import type { IndexedGraph } from '../graph/loader';
import type { CalleeRef, CallerRef, EnrichedFunction } from '../graph/types';
import { getCapabilitiesFor } from '../languages/capabilities';
import { languageOfFile } from '../languages/language-of-file';
import type { ContractDiff, DiffResult } from './diff';
import { buildDispatchIndex } from './dispatch';
import type { Flow } from './flows';

export function enrichChangedFunctions(
    graph: IndexedGraph,
    changedFiles: string[],
    diff: DiffResult,
    allFlows: Flow[],
    minConfidence: number,
    onlyChanged: boolean = false,
): EnrichedFunction[] {
    const changedSet = new Set(changedFiles);

    // Pre-index diff results
    const addedSet = new Set(diff.nodes.added.map((n) => n.qualified_name));
    const modifiedMap = new Map(diff.nodes.modified.map((m) => [m.qualified_name, m]));

    // Pre-index TESTED_BY — function-level when available, file-level as fallback.
    // `source_qualified` is the tested entity: a symbol (`a.ts::f`) when a test
    // calls it, a bare file (`a.ts`) from the filename fallback for languages
    // whose test calls don't resolve. Splitting `::` off EVERY edge is what
    // defeated the fallback-only intent this comment already described: one
    // tested function marked its whole file covered.
    const testedByEdges = graph.edges.filter((e) => e.kind === 'TESTED_BY');
    const testedFunctions = new Set(
        testedByEdges.filter((e) => e.source_qualified.includes('::')).map((e) => e.source_qualified),
    );
    const testedFiles = new Set(
        testedByEdges.filter((e) => !e.source_qualified.includes('::')).map((e) => e.source_qualified),
    );

    // Pre-index flows by function
    const flowsByFunction = new Map<string, string[]>();
    for (const flow of allFlows) {
        for (const qn of flow.path) {
            const list = flowsByFunction.get(qn);
            if (list) {
                if (!list.includes(flow.entry_point)) {
                    list.push(flow.entry_point);
                }
            } else {
                flowsByFunction.set(qn, [flow.entry_point]);
            }
        }
    }

    // Filter functions in changed files
    const changedFunctions = graph.nodes.filter((n) => {
        if (!changedSet.has(n.file_path)) {
            return false;
        }
        if (
            n.is_test ||
            n.kind === 'Constructor' ||
            n.kind === 'Class' ||
            n.kind === 'Interface' ||
            n.kind === 'Enum'
        ) {
            return false;
        }
        if (onlyChanged) {
            return addedSet.has(n.qualified_name) || modifiedMap.has(n.qualified_name);
        }
        return true;
    });

    // Method dispatch through extends/implements: a call resolved to the
    // declared type (`IRepo.find`) reaches the class that implements it.
    const dispatch = buildDispatchIndex(graph.edges, (qn) => graph.byQualified.has(qn));

    return changedFunctions
        .sort((a, b) => a.file_path.localeCompare(b.file_path) || a.line_start - b.line_start)
        .map((node) => {
            // Callers — include both direct callers AND callers of the overridden parent method.
            // When code calls `base.method()`, the edge points to the parent class method,
            // so overrides show 0 callers without this inheritance resolution.
            const callers: CallerRef[] = [];
            const seenCallers = new Set<string>();

            const collectCallers = (targetQN: string) => {
                for (const edge of graph.reverseAdjacency.get(targetQN) || []) {
                    if (edge.kind !== 'CALLS') {
                        continue;
                    }
                    if (seenCallers.has(edge.source_qualified)) {
                        continue;
                    }
                    if ((edge.confidence ?? 1.0) < minConfidence) {
                        continue;
                    }
                    seenCallers.add(edge.source_qualified);
                    const sourceNode = graph.byQualified.get(edge.source_qualified);
                    callers.push({
                        qualified_name: edge.source_qualified,
                        name: sourceNode?.name || edge.source_qualified.split('::').pop() || 'unknown',
                        file_path: sourceNode?.file_path || edge.file_path,
                        line: edge.line,
                        confidence: edge.confidence ?? 1.0,
                        ...(edge.tier ? { tier: edge.tier } : {}),
                        ...(edge.provenance ? { provenance: edge.provenance } : {}),
                        ...(edge.alternatives && edge.alternatives.length > 0
                            ? { alternatives: edge.alternatives }
                            : {}),
                    });
                }
            };

            // Direct callers
            collectCallers(node.qualified_name);

            // Dispatched callers: callers of the method this one overrides or
            // implements (`BasePaginator.get_result`, `IRepo.find`) reach it too.
            for (const parent of dispatch.parentsOf(node.qualified_name)) {
                collectCallers(parent);
            }

            // Callees
            const callees: CalleeRef[] = [];
            const seenCallees = new Set<string>();
            for (const edge of graph.adjacency.get(node.qualified_name) || []) {
                if (edge.kind !== 'CALLS') {
                    continue;
                }
                if (seenCallees.has(edge.target_qualified)) {
                    continue;
                }
                seenCallees.add(edge.target_qualified);
                const targetNode = graph.byQualified.get(edge.target_qualified);
                const name = targetNode?.name || edge.target_qualified.split('::').pop() || 'unknown';
                const params = targetNode?.params && targetNode.params !== '()' ? targetNode.params : '';
                const ret = targetNode?.return_type ? ` -> ${targetNode.return_type}` : '';
                callees.push({
                    qualified_name: edge.target_qualified,
                    name,
                    file_path: targetNode?.file_path || '',
                    signature: `${name}${params}${ret}`,
                    confidence: edge.confidence ?? 1.0,
                    ...(edge.tier ? { tier: edge.tier } : {}),
                    ...(edge.provenance ? { provenance: edge.provenance } : {}),
                });
                // A call to an interface or base method runs the implementations:
                // name them, with the confidence split across them.
                const implementations = dispatch.implementationsOf(edge.target_qualified);
                for (const impl of implementations) {
                    if (seenCallees.has(impl) || impl === node.qualified_name) {
                        continue;
                    }
                    seenCallees.add(impl);
                    const implNode = graph.byQualified.get(impl);
                    const implName = implNode?.name || impl.split('::').pop() || 'unknown';
                    const implParams = implNode?.params && implNode.params !== '()' ? implNode.params : '';
                    const implRet = implNode?.return_type ? ` -> ${implNode.return_type}` : '';
                    callees.push({
                        qualified_name: impl,
                        name: implName,
                        file_path: implNode?.file_path || '',
                        signature: `${implName}${implParams}${implRet}`,
                        confidence: (edge.confidence ?? 1.0) / implementations.length,
                        ...(edge.tier ? { tier: edge.tier } : {}),
                    });
                }
            }

            // Signature
            const shortName = node.name.includes('.') ? node.name.split('.').pop()! : node.name;
            const params = node.params && node.params !== '()' ? node.params : '';
            const ret = node.return_type ? ` -> ${node.return_type}` : '';
            const signature = `${shortName}${params}${ret}`;

            // Diff
            const isNew = addedSet.has(node.qualified_name);
            const modifiedNode = modifiedMap.get(node.qualified_name);
            const diffChanges = isNew ? [] : modifiedNode?.changes || [];
            const contractDiffs: ContractDiff[] = isNew ? [] : (modifiedNode?.contract_diffs ?? []);

            // Resolve language first — the caller-impact narration below consults
            // capability flags so we don't emit e.g. "must add await" for a Go
            // function that got a spurious `is_async` diff. Derived locally
            // from `file_path`; post-Phase-3.5 `node.language` uses the same
            // canonical keys so either source would work.
            const language = languageOfFile(node.file_path) ?? undefined;

            // Caller impact.
            // Per-field narration; skip fields the language semantically doesn't
            // support. Matches the suppression policy in
            // `prompt-formatter.ts::applicableContractDiffs` line-for-line:
            // same 3 fields (is_async, throws, decorators), same "default to
            // emit when caps is null" policy. If all narration-producing
            // fields are suppressed, caller_impact stays undefined.
            let callerImpact: string | undefined;
            if (contractDiffs.length > 0 && callers.length > 0) {
                const caps = language ? getCapabilitiesFor(language) : null;
                const isSuppressed = (field: ContractDiff['field']): boolean => {
                    if (!caps) {
                        return false;
                    }
                    if (field === 'is_async' && !caps.hasAsync) {
                        return true;
                    }
                    if (field === 'throws' && !caps.hasExceptions) {
                        return true;
                    }
                    if (field === 'decorators' && !caps.hasDecorators) {
                        return true;
                    }
                    return false;
                };

                const impacts: string[] = [];
                const paramsDiff = contractDiffs.find((d) => d.field === 'params');
                const returnDiff = contractDiffs.find((d) => d.field === 'return_type');
                if (paramsDiff) {
                    impacts.push(`${callers.length} callers may need param update`);
                }
                if (returnDiff) {
                    impacts.push(`${callers.length} callers may assume old return type`);
                }
                const asyncDiff = contractDiffs.find((d) => d.field === 'is_async');
                if (asyncDiff && !isSuppressed('is_async')) {
                    if (asyncDiff.new_value === 'true') {
                        impacts.push(`${callers.length} callers must add await (sync->async)`);
                    } else {
                        impacts.push(`${callers.length} callers may remove await (async->sync)`);
                    }
                }
                const throwsDiff = contractDiffs.find((d) => d.field === 'throws');
                if (throwsDiff && !isSuppressed('throws')) {
                    impacts.push(`${callers.length} callers may not handle new exception: ${throwsDiff.new_value}`);
                }
                callerImpact = impacts.length > 0 ? impacts.join('; ') : undefined;
            }

            return {
                qualified_name: node.qualified_name,
                name: node.name,
                parent_name: node.parent_name,
                kind: node.kind,
                signature,
                file_path: node.file_path,
                line_start: node.line_start,
                line_end: node.line_end,
                callers,
                callees,
                has_test_coverage: testedFunctions.has(node.qualified_name) || testedFiles.has(node.file_path),
                diff_changes: diffChanges,
                contract_diffs: contractDiffs,
                caller_impact: callerImpact,
                is_new: isNew,
                in_flows: flowsByFunction.get(node.qualified_name) || [],
                ...(node.is_exported !== undefined ? { is_exported: node.is_exported } : {}),
            };
        });
}
