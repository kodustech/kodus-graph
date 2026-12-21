import type { GraphEdge } from '../graph/types';
import { splitMethod } from './signature-collapse';

/** How far up or down an `extends` / `implements` chain dispatch is followed. */
const MAX_HIERARCHY_DEPTH = 5;

/**
 * Method dispatch through `extends` and `implements`.
 *
 * A call is resolved to the type the receiver is declared with: an injected
 * `IRepo` field makes `this.repo.find()` an edge to `IRepo.find`, which often
 * has no node at all (interface members are signatures, not bodies). The code
 * that runs is `Repo.find` in each class that implements `IRepo`. Without this
 * link a change to `Repo.find` shows no callers, and a function calling
 * `this.repo.find()` shows a callee with no body to read.
 */
export interface DispatchIndex {
    /** `P.m` for every ancestor `P` of the method's class (closest first). */
    parentsOf(methodQN: string): string[];
    /** `C.m` nodes for every descendant `C` of the method's owner type. */
    implementationsOf(methodQN: string): string[];
}

export function buildDispatchIndex(edges: GraphEdge[], nodeExists: (qn: string) => boolean): DispatchIndex {
    const parents = new Map<string, string[]>();
    const children = new Map<string, string[]>();
    for (const e of edges) {
        if (e.kind !== 'INHERITS' && e.kind !== 'IMPLEMENTS') {
            continue;
        }
        push(parents, e.source_qualified, e.target_qualified);
        push(children, e.target_qualified, e.source_qualified);
    }

    const walk = (start: string, next: Map<string, string[]>): string[] => {
        const out: string[] = [];
        const seen = new Set([start]);
        let frontier = [start];
        for (let depth = 0; depth < MAX_HIERARCHY_DEPTH && frontier.length > 0; depth++) {
            const following: string[] = [];
            for (const qn of frontier) {
                for (const n of next.get(qn) ?? []) {
                    if (!seen.has(n)) {
                        seen.add(n);
                        out.push(n);
                        following.push(n);
                    }
                }
            }
            frontier = following;
        }
        return out;
    };

    // Same separator the input used: `file::Class.method` (what the parser
    // emits) or the older `file::Class::method`.
    const join = (methodQN: string, owner: string, method: string) =>
        methodQN.endsWith(`::${method}`) && !methodQN.endsWith(`.${method}`)
            ? `${owner}::${method}`
            : `${owner}.${method}`;

    return {
        parentsOf(methodQN) {
            const split = splitMethod(methodQN);
            if (!split) {
                return [];
            }
            return walk(split.classQN, parents).map((p) => join(methodQN, p, split.method));
        },
        implementationsOf(methodQN) {
            const split = splitMethod(methodQN);
            if (!split) {
                return [];
            }
            return walk(split.classQN, children)
                .map((c) => join(methodQN, c, split.method))
                .filter((qn) => qn !== methodQN && nodeExists(qn));
        },
    };
}

function push(map: Map<string, string[]>, key: string, value: string): void {
    const list = map.get(key);
    if (list) {
        list.push(value);
    } else {
        map.set(key, [value]);
    }
}
