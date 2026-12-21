/**
 * Parse unified diff output to extract the lines a change actually touched.
 * Used by `context --diff` to decide which functions changed: a function
 * changed when a changed line falls inside it, never because a context line
 * of the hunk does.
 */

/**
 * One way to place a block of changed lines. A block of pure additions or pure
 * deletions can often slide over identical neighbouring lines and still
 * describe the same change (git and each provider pick one placement), so a
 * block lists every equivalent placement.
 */
export type ChangePlacement =
    /** Added lines on the new side, 1-based and inclusive. */
    | { kind: 'added'; first: number; last: number }
    /**
     * Lines removed with nothing added in their place. `at` is the 1-based
     * new-side line that follows the removed lines. `continuesAbove`: the
     * removed lines carry on the indented body that ends right above them
     * (Python, where no closing line ends a function). `lastAttaches`: the last
     * removed line belongs to the declaration below it (a decorator, attribute
     * or comment).
     */
    | { kind: 'deleted'; at: number; continuesAbove: boolean; lastAttaches: boolean };

export interface ChangeBlock {
    placements: ChangePlacement[];
}

export interface DiffHunk {
    /** First line of the hunk on the new (post-change) side, context included */
    newStart: number;
    /** Number of lines in this hunk on the new side, context included */
    newCount: number;
    /**
     * The changed lines of the hunk. Set by `parseDiffHunks`; when absent (a
     * hunk built by hand) the whole span counts as changed.
     */
    blocks?: ChangeBlock[];
}

interface HunkLine {
    type: ' ' | '+' | '-';
    text: string;
    /** 1-based new-side line: the line itself for ' ' / '+', the next new-side line for '-' */
    newLine: number;
}

/**
 * Parse a unified diff string into per-file hunks with their changed lines.
 *
 * Accepts standard `git diff` / `git format-patch` output as well as
 * GitHub-style patches (individual file patches concatenated).
 *
 * @returns Map from file path (relative, no leading slash) to its hunks
 */
export function parseDiffHunks(diffContent: string): Map<string, DiffHunk[]> {
    const result = new Map<string, DiffHunk[]>();
    let currentFile: string | null = null;
    let hunk: { meta: DiffHunk; lines: HunkLine[]; oldLeft: number; newLeft: number; nextNew: number } | null = null;

    const closeHunk = (): void => {
        if (hunk && currentFile) {
            hunk.meta.blocks = changeBlocks(hunk.lines, {
                elixir: /\.exs?$/.test(currentFile),
                indented: /\.pyi?$/.test(currentFile),
            });
            result.get(currentFile)!.push(hunk.meta);
        }
        hunk = null;
    };

    const allLines = diffContent.split('\n');
    for (let n = 0; n < allLines.length; n++) {
        const line = allLines[n];
        // Inside a hunk the header counts say where it ends, so a body line
        // such as `--- a` (a removed `-- a`) is not read as a file header. A
        // header that shows up early (a hunk cut short) still ends the hunk.
        const header =
            line.startsWith('@@ ') ||
            line.startsWith('diff --git ') ||
            (line.startsWith('--- ') && (allLines[n + 1] ?? '').startsWith('+++ '));
        if (hunk && (hunk.oldLeft > 0 || hunk.newLeft > 0) && !header) {
            const tag = line[0];
            if (tag === '\\') {
                continue; // "\ No newline at end of file"
            }
            if (tag === '+') {
                hunk.lines.push({ type: '+', text: line.slice(1), newLine: hunk.nextNew++ });
                hunk.newLeft--;
                continue;
            }
            if (tag === '-') {
                hunk.lines.push({ type: '-', text: line.slice(1), newLine: hunk.nextNew });
                hunk.oldLeft--;
                continue;
            }
            if (tag === ' ' || line === '') {
                // Some tools strip the space of an empty context line.
                hunk.lines.push({ type: ' ', text: line.slice(1), newLine: hunk.nextNew++ });
                hunk.oldLeft--;
                hunk.newLeft--;
                continue;
            }
            // Truncated hunk: fall through and read the line as a header.
        }
        if (line.startsWith('\\')) {
            continue;
        }

        if (line.startsWith('diff --git ') || line.startsWith('--- ')) {
            closeHunk();
            if (line.startsWith('diff --git ')) {
                currentFile = null;
            }
            continue;
        }

        // File header: `+++ b/path`, `+++ path` (GitHub patch), `+++ /dev/null` (deleted file)
        if (line.startsWith('+++ ')) {
            closeHunk();
            const raw = line.slice(4).split('\t')[0];
            if (raw === '/dev/null') {
                currentFile = null;
                continue;
            }
            const path = raw.replace(/^a\/|^b\//, '');
            currentFile = path || null;
            if (currentFile && !result.has(currentFile)) {
                result.set(currentFile, []);
            }
            continue;
        }

        // Hunk header: @@ -oldStart,oldCount +newStart,newCount @@
        if (line.startsWith('@@')) {
            closeHunk();
            const match = line.match(/^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
            if (match && currentFile) {
                const newStart = parseInt(match[2], 10);
                const newCount = match[3] !== undefined ? parseInt(match[3], 10) : 1;
                const oldCount = match[1] !== undefined ? parseInt(match[1], 10) : 1;
                hunk = {
                    meta: { newStart, newCount },
                    lines: [],
                    oldLeft: oldCount,
                    newLeft: newCount,
                    // A hunk that adds nothing names the line before the change.
                    nextNew: newCount === 0 ? newStart + 1 : newStart,
                };
            }
        }
    }
    closeHunk();

    return result;
}

const isBlank = (text: string): boolean => text.trim() === '';

/** A leading `@name` or `@name(...)` with balanced parentheses on the line. */
const DECORATOR_ON_LINE = /^@[\w.:]+(\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))?/;

/**
 * Whether a removed line belongs to the declaration below it: a decorator,
 * attribute or annotation (or the closing line of a multi-line one), or a
 * comment. A decorated field on one line (`@Input() name: string;`,
 * `@Autowired private Repo repo;`) is a declaration of its own, not one.
 */
function attachesBelow(text: string, elixir: boolean): boolean {
    const t = text.trim();
    if (t === '') {
        return false;
    }
    // Comments, `#[attr]`, `[Attr]`, the end of a docstring or heredoc.
    if (/^(\/\/|\/\*|\*|#|--|"""|''')/.test(t) || /^\[.*\]$/.test(t)) {
        return true;
    }
    // The closing line of multi-line decorator arguments: `)`, `})`, `)]`.
    if (/^[)\]}]*[)\]]+[,;]?$/.test(t)) {
        return true;
    }
    if (!t.startsWith('@')) {
        return false;
    }
    if (elixir) {
        return true; // `@doc`, `@spec`, `@impl` sit above the `def`
    }
    const rest = t.replace(DECORATOR_ON_LINE, '').trim();
    return rest === '' || rest.startsWith('(') || rest.startsWith('//') || rest.startsWith('#');
}

/** Group a hunk's changed lines into blocks and list each block's placements. */
interface FileSyntax {
    /** Elixir: `@doc` / `@spec` attributes sit above the `def`. */
    elixir: boolean;
    /** Python: a body ends at its last statement, with no closing line. */
    indented: boolean;
}

const indentOf = (text: string): number => text.length - text.trimStart().length;

/**
 * Whether removed lines starting with `first` carry on the body that ends on
 * `above`: only in indentation-scoped files, and only when they are indented
 * at least as deep (a removed last statement, not a removed `def` below).
 */
function continuesAbove(above: HunkLine | undefined, first: string, syntax: FileSyntax): boolean {
    if (!syntax.indented || !above || above.type !== ' ' || isBlank(first) || isBlank(above.text)) {
        return false;
    }
    return indentOf(first) >= indentOf(above.text);
}

function changeBlocks(lines: HunkLine[], syntax: FileSyntax): ChangeBlock[] {
    const blocks: ChangeBlock[] = [];
    let i = 0;
    while (i < lines.length) {
        if (lines[i].type === ' ') {
            i++;
            continue;
        }
        let j = i;
        while (j + 1 < lines.length && lines[j + 1].type !== ' ') {
            j++;
        }
        blocks.push({ placements: placements(lines, i, j, syntax) });
        i = j + 1;
    }
    return blocks;
}

/**
 * Every placement of the changed lines `lines[i..j]`. A block that only adds
 * (or only removes) slides up while the context line above equals its last
 * line, and down while the context line below equals its first line: each
 * step describes the same change.
 */
function placements(lines: HunkLine[], i: number, j: number, syntax: FileSyntax): ChangePlacement[] {
    const types = new Set(lines.slice(i, j + 1).map((l) => l.type));
    if (types.size > 1) {
        const added = lines.slice(i, j + 1).filter((l) => l.type === '+');
        return [{ kind: 'added', first: added[0].newLine, last: added[added.length - 1].newLine }];
    }
    const type = lines[i].type;
    const at = (k: number): ChangePlacement => {
        // `k` = how far the block moved (negative = up). Lines between the old
        // and new position are context, so new-side numbers shift by `k`.
        if (type === '+') {
            return { kind: 'added', first: lines[i].newLine + k, last: lines[j].newLine + k };
        }
        return {
            kind: 'deleted',
            at: lines[j].newLine + k,
            continuesAbove: continuesAbove(lines[i + k - 1], lines[i + k].text, syntax),
            lastAttaches: attachesBelow(lines[j + k].text, syntax.elixir),
        };
    };
    const result = [at(0)];
    for (let k = 1; i - k >= 0 && lines[i - k].type === ' ' && lines[i - k].text === lines[j - k + 1].text; k++) {
        result.push(at(-k));
    }
    for (
        let k = 1;
        j + k < lines.length && lines[j + k].type === ' ' && lines[j + k].text === lines[i + k - 1].text;
        k++
    ) {
        result.push(at(k));
    }
    return result;
}

/** Whether one placement of a block changes the lines [lineStart, lineEnd]. */
function placementTouches(p: ChangePlacement, lineStart: number, lineEnd: number): boolean {
    if (p.kind === 'added') {
        return p.first <= lineEnd && p.last >= lineStart;
    }
    // Removed lines sat between new-side lines `at - 1` and `at`.
    if (p.at - 1 >= lineStart && p.at <= lineEnd) {
        return true; // inside the range
    }
    // Right above the range: a removed decorator, attribute or comment line.
    // Anything else (a blank separator, a field, a whole method) was a
    // declaration of its own.
    if (p.at === lineStart && p.lastAttaches) {
        return true;
    }
    // Right below the range: a removed last statement of a Python body. In
    // brace languages the closing line is part of the range, so a deletion
    // right below it is something else.
    return p.at - 1 === lineEnd && p.continuesAbove;
}

/**
 * Check whether the diff changed any line of a node's range in the same file.
 *
 * Lines are 1-based, like the hunks. Graph nodes are 0-indexed
 * (`line_start` in docs/SCHEMA.md), so callers pass `line_start + 1`; to count
 * changes to decorators and the comment above, pass `leading_line_start + 1`.
 *
 * Only changed lines count, never the context lines around them. A block of
 * changed lines counts only when every equivalent placement of it falls in
 * the range, so the result does not depend on where a provider slid it. Hunks
 * without `blocks` (built by hand) fall back to whole-span overlap.
 */
export function overlapsWithDiff(
    filePath: string,
    lineStart: number,
    lineEnd: number,
    diffHunks: Map<string, DiffHunk[]>,
): boolean {
    const hunks = diffHunks.get(filePath);
    if (!hunks || hunks.length === 0) {
        return false;
    }

    for (const hunk of hunks) {
        if (hunk.blocks) {
            if (hunk.blocks.some((b) => b.placements.every((p) => placementTouches(p, lineStart, lineEnd)))) {
                return true;
            }
            continue;
        }
        // A hunk with newCount=0 means pure deletion at that point — skip
        if (hunk.newCount === 0) {
            continue;
        }

        const hunkEnd = hunk.newStart + hunk.newCount - 1;

        if (lineStart <= hunkEnd && lineEnd >= hunk.newStart) {
            return true;
        }
    }

    return false;
}
