# Changelog

All notable changes to kodus-graph are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.3.4] — 2026-12-21

### Changed

- **`parse` overlaps parsing with extraction.** While one batch is extracted on
  the JS thread, the next one is already parsing on ast-grep's thread pool, so
  neither side waits for the other. Extraction still walks files in input
  order, so the graph is unchanged. On the kodus-ai monorepo (5,339 files) the
  parse went from 337 s to 135 s at `--max-memory 512`, with an identical graph
  (59,557 nodes, 140,024 edges).
- **Lint and format with oxlint and oxfmt** instead of Biome. `bun run lint`
  now runs `oxlint --deny-warnings` and `oxfmt --check`; unused imports and
  variables both fail it.
- **Bun 1.4.5**, pinned in `.bun-version` and read by CI (it was `latest`).
- `bun test` runs with `--parallel` (31 s to 11 s on 1,420 tests).
- Standalone binaries are built with `--bytecode`: about 0.26 s to 0.07 s per
  invocation, 3.5% larger.
- ast-grep language packages, `@ast-grep/napi` 0.51.4, commander 15 and
  TypeScript 7.1 updated to their latest releases.

### Fixed

- **Parsing a long class or `impl` no longer exhausts memory.** Decorator and
  test-annotation lookups walked previous siblings with `prevAll()`, which
  builds every earlier sibling before the first step. They now step with
  `prev()`. A generated Rust file with one 20,874-line `impl` went from
  6,211 MiB peak and 13.4 s to 1,175 MiB and 1.4 s, with an identical graph.
- **`context --diff` marks a function changed only when a changed line falls in
  it.** Any function overlapping a hunk's span counted, context lines included,
  so a neighbour within three lines of an edit was reported as "Function body
  modified" (visible since the diff hunks seed changed functions and graph lines
  are compared 1-based). Changes to a function's decorators, attributes,
  annotations or the comment directly above it still count, through a new
  optional node field, `leading_line_start`. A field with a same-line decorator
  above a method no longer marks the method, and a block of added or removed
  lines that a provider can place on either side of identical lines counts only
  where every placement agrees.
- `parseDiffHunks` no longer gives a deleted file's hunks to the file before it,
  and reads a removed line starting with `--- ` as part of the hunk.
- A deletion right below a function counts for it only in Python (a removed last
  statement), so deleting an adjacent method does not mark the one above.

### Added

- **Method dispatch through `extends` and `implements`.** A call resolves to
  the receiver's declared type (`this.repo.find()` to `IRepo.find`, often with
  no node), so a change to `Repo.find` showed no callers. Blast radius and the
  enriched callers and callees now link a method to the callers of the members
  it implements or overrides, up to five levels of hierarchy.
- A one-time warning when the memory cap keeps shrinking the batch size,
  suggesting a higher `--max-memory`.
- A `CI` workflow that runs `bun run check` on pull requests and pushes to
  `main`. Only the publish workflow ran it before.

## [0.3.3] — 2026-10-23

### Added

- **Direct local dependencies in XML review context.** Each changed function now
  renders bounded `<Callees>` / `<Callee>` entries with the resolved file,
  signature, confidence, and resolution tier. This gives review agents the
  local behavior a change delegates to without expanding to whole files.
- `context --format xml --max-callees <n>` to set the direct-dependency budget
  per changed function (default: 5).

- `parse --min-confidence <n>` leaves CALLS edges below `n` out of the graph
  (default: keep all). `0.5` matches what `analyze` / `context` use; on Apache
  Dubbo it takes the graph from 152 to 80 MB. Recorded as
  `metadata.min_confidence` and applied again by `update`. TESTED_BY is derived
  before the cut, so test coverage is unchanged.
- `parse --no-gitignore` and `outline --no-gitignore` to also read ignored paths
  (`outline --dir` now skips git-ignored files by default, like `parse`).
- `metadata.discovery` in the graph (schema **2.2**, additive) recording the
  discovery settings `update` reuses. `gitignore_requested` is the policy
  (`update` replays it); `respect_gitignore` is the outcome — whether git
  actually produced the file list, false for a walk fallback (no work tree, or
  git failing, e.g. "dubious ownership" on a CI mount). A one-off git failure
  therefore doesn't pin the graph to the walk, and `update` warns whenever the
  outcome changes between runs, so ignored paths are never added or dropped
  silently. Walking a git checkout also logs a warning. The public
  `parseMetadataSchema` validates the new field instead of stripping it.
  A graph built with `parse --files` records the list, and `update` refreshes
  exactly those files: it used to re-list the whole repository, widening the
  graph and dropping any named file git ignores.

### Changed

- `@ast-grep/napi` 0.45.3 → 0.51.0 (with zod, biome and dev tooling). Parsing
  the kodus-ai monorepo before and after gives the same graph.

- `context-of` now ignores CALLS edges below 0.5 for callers/callees, like
  `analyze` and `context`; pass `--min-confidence 0` to see every edge.

- The first `update` of a graph parsed before this release drops nodes from
  git-ignored files (it now discovers files the way `parse` does). Use
  `parse --no-gitignore` if you want ignored paths kept.
- No manual step to upgrade a graph: the first `update` of a graph written
  before this release (no `metadata.file_hashes` / `metadata.re_exports`)
  re-parses every file once and records both, so it matches a fresh parse;
  later updates are incremental again.

### Fixed

- **Caller budget prioritization.** When caller slots are capped, production
  callers are emitted before test callers. Ordering stays deterministic by
  confidence and source location within each group. Helpers declared in a file
  that holds test cases (a `run()` in a spec file) rank as test callers too:
  they are not Test nodes themselves, and used to take slots ahead of
  production code.

- **Signature collapse never fired.** Sibling implementations were matched as
  `file::Class::method`, but the parser emits `file::Class.method`, so
  `REVIEW TOGETHER` / `<ReviewTogether>` never grouped them and the prompt's
  "similar:" sibling hints never appeared. Both forms are now read.
- PHP `new App\Foo()` / `new \App\Foo()` produced no construction edge: the
  namespace separator was kept in the class name.
- Count flags (`--hub-threshold`, `--max-depth`, `--max-callees`, `--limit`, …)
  went through `parseInt`, so `--hub-threshold abc` silently turned hub damping
  off and `1.5` / `-1` were accepted. They now reject anything but a
  non-negative integer, like `--min-confidence`.

- `update` now produces the same graph as a fresh `parse`. It re-parsed only
  the changed files and kept every other edge, so callers of a renamed or
  deleted symbol kept pointing at nothing and a call to a newly defined
  function never got its edge. It now also re-parses the dependents (unchanged
  files with an edge into a changed, added or deleted file), follows barrels
  outside the slice (`metadata.re_exports`), stops treating symbol-less files
  as new on every run (`metadata.file_hashes`), and resolves with the
  untouched files' types, return types and class hierarchy. Verified
  edge-for-edge against a fresh parse on the kodus-ai monorepo after editing a
  file imported by 406 others: identical graph, 6 s instead of 27 s. A no-op
  `update` returns in ~1.5 s instead of re-parsing every symbol-less file.
- `parse` never emitted USES_TYPE edges to an enum declared in another file:
  enums weren't in the symbol table (only `update`'s baseline seed had them).
- Ties between same-named candidates were broken by symbol-table insertion
  order, so the same call could resolve differently depending on how the table
  was filled. They are now broken by qualified name.

- `parse` now honours `.gitignore`. Inside a git work tree the file list comes
  from `git ls-files --cached --others --exclude-standard` (nested ignore files,
  `.git/info/exclude`, `core.excludesFile`), with the built-in skip list still
  applied on top. Ignored directories such as local worktrees or generated code
  used to be parsed, duplicating every symbol they copied (on this repository:
  1,120 → 368 files). Outside a work tree the filesystem walk is unchanged.
- `update` re-discovers files with the same `--include` / `--exclude` the graph
  was parsed with. It used to ignore them, so the first `update` re-added files
  the original `parse --exclude` had left out.

- `parse` silently dropped whole files on large repositories, a different set
  on every run. The batch loop advanced by the batch size chosen *after* the
  batch ran, so each time the memory monitor grew the batch, the files in
  between were skipped (a shrink re-read files instead). On a 4.6k-file
  monorepo, ~50 files per run were missing, so their symbols showed no callers
  and no tests. The same run also varied in ~0.3% of CALLS edges: files were
  extracted in parse-completion order, and the resolver breaks ties between
  same-named candidates by insertion order. Extraction now follows input order,
  and repeated parses of the same tree produce identical graphs.
- `parse --out .kodus-graph/graph.json` (the path the docs recommend) failed
  with `ENOENT` on a fresh checkout: the output directory was never created.

- Calls on a receiver whose type is known but not declared in the repo (Java
  `String`, `URLDecoder`, `Integer`; TS `Date`, `Array`, `Math`) were pinned
  on same-named repo methods by the name cascade (`s.trim()` → `StringUtils.trim`,
  `Date.now()` → a test helper named `now`). They are now recognised as
  external and produce no edge. On Apache Dubbo this removed 18,225 false CALLS
  edges (2,343 of them at 0.5/0.6, above the default filter) and shrank the
  graph from 195 to 152 MB; on the kodus-ai monorepo, 1,839 false edges. Known
  limitation: a receiver built with `new <variable>()` (a class held in a
  variable) is also treated as external.
- Graphs over ~512 MB could not be read under Node (`Cannot create a string
  longer than 0x1fffffe8 characters`): the writer streams, the readers did not.
  Reading falls back to a line-by-line parse when the file doesn't fit in a
  string; smaller files keep the fast whole-file path on Bun and Node.
- `context` compared 0-indexed node lines with 1-based diff hunks: a change on
  a function's last line was missed, and one on the line just above it (a
  comment or annotation) marked the function changed.

## [0.3.2] — 2026-07-27

Two fixes diagnosed from a real Keycloak multi-module PR review trace.

### Fixed

- **False "unresolved" imports.** The context formatters flagged an import
  `unresolved` whenever its target file had no parsed nodes — which, in a
  changed-files slice with no seeded baseline, is nearly every cross-file import
  (21 of ~26 false positives on the observed PR). Real repo dependencies read as
  broken imports, undermining trust in the whole map. An import is now flagged
  `unresolved` ONLY when its target file WAS parsed yet declares no matching
  symbol (a genuine dead/barrel import); a target file that wasn't parsed is
  treated as unknown, not unresolved.
- **Java unqualified inherited calls.** An idiomatic `printFeatureDisabled()`
  call (implicit `this`, no prefix) from a subclass resolved at the weak name
  cascade (`unique`, 0.50) instead of walking the class hierarchy to the base
  that declares it (`same`, 0.85) — mislabelling a correct edge as low
  confidence. Unqualified Java calls now carry their enclosing class so the class
  tier resolves them through inheritance. Safe for statically-imported methods
  (the class tier misses and falls through to the cascade unchanged).

## [0.3.1] — 2026-07-23

Cross-file recall + review-context work. All additive — existing outputs and the
tier distribution are unchanged.

### Added

- **Coupling neighbourhood** in `context` ("REVIEW TOGETHER") — a second,
  bidirectional + hub-damped blast radius answering "what else to review with
  this change" (siblings + dependencies), distinct from the reverse blast radius
  ("what breaks"). Opt-in in the library (default reverse), default on the CLI
  via `--coupling-direction` / `--hub-threshold`. The risk score stays reverse
  and never consumes it.
- **Signature-collapse** in the context output — interchangeable sibling-method
  implementations (grouped by shared base via `INHERITS`, never by name alone)
  render as one `method ×N (ClassA, ClassB, …)` entry.
- **Heuristic event-coupling edges** (`provenance: 'heuristic'`) — emitter→handler
  pairs matched by literal channel name, which static resolution structurally
  can't see (the callee is the generic `emit`/`on`, dropped as noise). TypeScript
  (`emit`/`@OnEvent`/`.on`), Python (pyee-style), and Ruby
  (`ActiveSupport::Notifications`). Low confidence, no tier — enters the blast
  radius as a labelled guess without ever passing for a verified call.

### Fixed

- `context` no longer reports "0 changed" when `--graph` (a baseline built from
  HEAD, required for accurate cross-file edges) is combined with `--diff`: the
  diff hunks now SEED changed functions instead of only filtering them, so
  passing the full graph never zeroes out the changed set.

## [0.3.0] — 2026-07-20

First public release since `0.2.19`. It consolidates all work done between
`0.2.19` and today — the `0.6.0` → `0.3.0` sections further down were internal
development milestones that were never published to npm, and are folded into
this release.

### Added

- Six graph-query / context commands: `context-of` (a symbol's callers, callees,
  used types, and tests in one query), `path` (shortest call path A→B), `rank`
  (symbols by structural importance), `status` (graph freshness vs. disk),
  `pr-overlap` (merge risk and cross-impact between two changesets), and
  `subsystem-context` (a PR's module + hub/bridge role + caller/callee neighbourhood).
- Bash language support — now **16 languages** (including C and C++).
- `communities --topological`: Louvain community detection with hub/bridge roles
  and an in-house Leiden connectivity guarantee.
- Blast radius now propagates `INHERITS` (base-class changes reach subclasses)
  and `USES_TYPE` (type-only dependencies); each impacted symbol reports how it
  is reached (`via calls / import / type / inherits`).
- `parse --max-files` / `--allow-partial` guardrails — fail loud over a file cap
  unless a partial graph is explicitly requested.

### Fixed — call resolution (validated against the TypeScript compiler as ground truth)

- Same-file/import shadowing: an imported name is no longer stolen by a same-file
  object-literal method of the same spelling (same-tier precision 98.2% → 100%).
- DI and `this.`/`super.` calls to **inherited** methods now resolve to the base
  class that declares them instead of a phantom subclass node — restoring the
  blast radius into base methods (measured recall 89.4% → 94.1% on a NestJS corpus).
- DI calls to generic-named methods (`get`/`set`/`has`) are no longer dropped by
  the noise filter when the injected field type is known.
- Risk score: the four factors now measure what they claim.

### Guarantees

- A no-network test proves the parse path makes zero network calls — an auditable
  on-device claim.

> The version headers below (`0.6.0` → `0.3.0`, Apr–Jul 2026) are pre-publication
> development history, never released to npm, and are consolidated into the
> `0.3.0` release above.

## [0.6.0] — 2026-07-15

The "say what you actually know" release. Barrel imports silently erased the call
graph on any TS/JS repo that uses them; three of four risk factors measured
something other than what they claimed; and the resolver's five confidence tiers
were discarded at serialization, so a name guess and a typed resolution reached
the model as the same assertion.

**Risk scores will change, mostly upward.** That is corrected behaviour becoming
visible, not a regression. The scores were never calibrated against outcome data
and still aren't — they order attention, they don't predict defects. Re-baseline
before comparing across versions.

### ⚠ Breaking

- **`caps.complexity` is replaced by `caps.cyclomatic` (default 10) and
  `caps.lines_of_code` (default 50).** One cap normalized two different units:
  `risk-score` prefers cyclomatic complexity whenever nodes carry it — the
  default on any modern graph — and divided it by 50, a figure calibrated for
  lines. A function at cyclomatic 10 scored 10/50 = 0.2, contributing 0.04 of an
  available 0.20; the factor had a weight but no voice. The Zod schema is
  `.strict()`, so a `--risk-config` carrying the old key now fails loudly rather
  than normalizing against the wrong unit.

### Highlights

- **Barrel imports resolve.** `languageOfFile` returns `'TypeScript'` / `'Tsx'` /
  `'JavaScript'` (ast-grep `Lang` casing) while the import-resolver registry was
  keyed `'ts'` / `'typescript'` only. So `buildReExportMap` missed for every TS/JS
  file, `export { x } from './x'` was never followed, imports stayed pointed at
  the barrel — and because a pure barrel declares no symbol, the builder then
  dropped every CALLS edge through it as an external target. A NestJS / Angular /
  monorepo repo produced **zero call edges** and reported `impactedCallers="0"`,
  which downstream is indistinguishable from code nothing calls. TS/JS/TSX only;
  Python barrels (`__init__.py`) go through the ordinary import path and were
  never affected.
- **`TESTED_BY` means a test calls it.** It came from imports: any resolved
  import out of a test file marked the imported file — and every function in it —
  as tested. A test importing a single constant reported "0/3 untested" across
  three untested functions, and `test_gaps` is 30% of the score.
- **Confidence reaches the consumer.** Every `<Caller>` carries the `tier` and
  `confidence` it was resolved with, and the output states its own limits.
- **`analyze` and `context` agree.** They walked different blast-radius depths
  over the same graph, each internally consistent.

### Added

- **`USES_TYPE` edges (schema 2.1).** A function's signature naming a type this
  repo declares is a dependency the call graph cannot see: `checkout(o: Order)`
  calls nothing in `types.ts`, so changing `Order` — renaming a field, adding a
  required one — reported a blast radius of **zero** while every function taking
  one broke. The IMPORTS edges existed but are file-to-file, and the blast radius
  seeds from symbols, so they never met. Emitted only when the name resolves
  through the file's import map and lands on a Class/Interface/Enum, so
  primitives and parameter names produce nothing; weighted 0.8, below the
  receiver tier, because naming a type is not proof that every change to it
  breaks the signature. Additive — graphs parsed before 2.1 simply lack them.
- `<Caller confidence tier>` and `<ChangedFunction exported>` in XML output;
  `CallerRef.tier`, `CalleeRef.confidence` / `tier`, `EnrichedFunction.is_exported`.
- A header on `<CallGraph>` naming what static analysis cannot see — reflection,
  dynamic dispatch, consumers outside the repo — so absence from the map is not
  read as absence from the codebase.
- `analyze --max-depth`, a flag it never accepted.
- `resolveCallsForGraph(rawGraph, symbolTable, importMap)` — a resolver entry
  point that cannot be called with the wrong arguments.
- `GraphIndex.testedFunctions`, `GraphIndex.isTested`, `GraphIndex.hierarchyShare`.
- `scripts/generate-examples.sh` — `examples/` is regenerated from a real
  baseline-plus-diff run instead of being hand-maintained.

### Changed

- **blast_radius** normalizes as `log1p(n) / log1p(cap)`, saturating at the cap.
  Under `n / 20` the 0 → 1 caller jump — dead code vs code something depends on —
  was worth 0.017 of an available 0.35, and 40 callers scored the same as 20.
- **inheritance** is the share of changed symbols sitting in a hierarchy,
  counting a method through its owning class. It was a file-scoped boolean:
  touching a comment beside one `class X implements Y` scored full weight.
- **`update`** streams its output. `JSON.stringify(output, null, 2)` over the
  whole merged graph throws `Invalid string length` past ~512MB, undoing the
  adaptive batch sizing that holds parse memory down.
- **`update`** seeds its symbol table from the baseline graph it already loads.
  A slice-only table makes every name look unique, promoting genuinely ambiguous
  calls from 0.30 to 0.60 — above the default `--min-confidence 0.5` — so
  `update` published edges `parse` discards, aimed at whichever definition
  happened to be in the slice.
- **`analyze` / `diff` / `update`** pass all seven resolver arguments. They
  passed four, and the rest default to empty maps: silently disabling the
  receiver tier's inheritance walk (0.85 → 0.60 on an inherited method), the
  chained-call pass, and `@IMPORT:` / `@CALLEE:` deferred resolution.
- `DEFAULT_BLAST_MAX_DEPTH = 3` is the single spelling of a depth previously
  written three times, with `analyze` silently taking a fourth.
- Filename-matched `TESTED_BY` resolves by path proximity, and only for languages
  whose test calls don't resolve at all. `tests/user.test.ts` claimed every
  `user.*` in the repo, so a test for `createUser` vouched for
  `src/admin/user.ts::deleteAllUsers`.

### Fixed

- `EdgeKind` is one list (`EDGE_KINDS`), which the Zod schemas in `graph/loader`
  and `shared/schemas` now derive from. All three spelled the members out
  separately, so adding a kind left both validators rejecting graphs this code
  had just written — and `analyze --graph` answered by silently falling back to a
  graph-less path rather than failing on the mismatch.
- `graph/builder.ts` reports CALLS edges dropped for targeting an in-repo file
  that declares no symbols, instead of swallowing them. That silence is how the
  barrel bug survived 1219 passing tests.
- The symbol-to-file flattening of `TESTED_BY` in three places — `graph-index`,
  `enrich`, `xml-formatter` — each letting one tested function vouch for its
  whole file.

### Removed

- `GraphIndex.hasInheritanceInFiles`, superseded by `hierarchyShare`.

## [0.5.0] — 2026-06-24

The "grammar-drift guard" release. Per-language extractors no longer carry
tree-sitter kind strings as scattered literals — a `@ast-grep/lang-*` bump
that renamed a node kind used to break extraction silently. New `outline`
command, a measured receiver-type speedup, and a now-stable test gate.

### Highlights

- **New `kodus-graph outline` command** — a compact structural outline of a
  file's symbols (signature, line range, flags), parse-on-demand and
  local-only. With `--graph` it enriches each symbol with cross-file CALLS
  fan-in/fan-out, and with `--blast` the blast-radius size — the impact view
  a purely syntactic outline can't produce.
- **Grammar-drift guards for all 14 languages** — every node kind a
  per-language extractor matches now lives in a typed `kinds.ts` (`as const`)
  with a sanity test that fails if the grammar stops emitting it. A typo is a
  compile error; a grammar rename is a red test, not a silently empty graph.
- **`@ast-grep/napi` 0.42 → 0.44** on a single package manager (Bun); the
  duplicate, out-of-sync `yarn.lock` is gone.

### Added

- **`outline` command** — `--files`/`--dir`, `--format text|json`,
  `--exported-only`, `--graph` (CALLS fan-in/out), `--blast` (blast-radius
  size), `--max-depth`, `--out -`. Methods nest under their declaring class.

### Changed — Internal / anti-fragility

- **Centralized tree-sitter kinds (14 languages)** — each extractor consumes a
  dedicated `src/languages/<lang>/kinds.ts` (and `*_FIELDS` where field names
  are used). The shared `LANG_KINDS` map is deleted.
- **Dead cross-language code removed** — the kinds-sanity guards exposed
  branches copied between extractors that the grammar can never emit (Rust
  `impl`/`use_tree`/`scoped_identifier`, JS `string_fragment`, C++
  `namespace_name`, dart `default_formal_parameter`, python
  `async_function_definition`, ts `nested_identifier`, plus C#'s
  `type_identifier`/`parameter_modifier`). Each verified absent from the
  grammar's `node-types.json`; behavior-identical.
- **Shared `stripImportKeyword` helper** — the byte-identical import text
  fallback, deduplicated across 8 C-style extractors.
- **`java/kinds.ts` keys to camelCase** — consistent with the other 13.

### Performance

- **Receiver-type scope index** — replaced the per-call O(calls × scopes)
  containment scan (TS + Python) with a precomputed scope index: an O(1)
  `boundNames` gate plus a smallest-first early break. Byte-identical output,
  ~20% faster receiver-type inference (measured on a 2500-file sample;
  concentrated on the large files that drove the quadratic).
- **`outline` impact map** — container lookup is O(1) (Map by name) and
  `buildImpactMap` scores only the outlined nodes, not the whole graph
  (avoids O(V × E) / OOM with `--blast`).

### Fixed

- **Flaky test gate** — full `bun test` runs intermittently failed (~1-in-5)
  at a 5000ms filesystem setup/cleanup timeout; Bun 1.3.x doesn't honor the
  `bunfig.toml` `[test] timeout`. Set `--timeout 30000` via the `test`
  script. 12/12 consecutive green runs.

## [0.4.0] — 2026-05-01

The "honest receiver tier" release. Two latent extractor bugs were silently
neutralizing 95% of Java's receiver-tier work; fixing them moved keycloak
from 0.745 → 0.430 ambiguous ratio. Java promoted from `basic` to `full`.
Eight new resolver capabilities, cross-file aggregation, and structural
extractor fixes across multiple languages.

### Highlights

- **Java promoted to full tier 🟢** — keycloak (7657 files) clears the bar:
  resolved 94.3%, ambig 43.0%, receiver 1620/1k. Was `basic` with 0.745
  ambig before.
- **Cross-file aggregation** — receiver type now resolves cross-file via
  `@CALLEE:` (deferred return type) and `@IMPORT:` (deferred imported
  binding) markers. Six languages.
- **Six latent extractor bugs fixed** — Java/Kotlin/C#/Go all had
  silent `field('return_type')` mismatches that crippled chain-pass +
  deferred-callee for those languages. Plus Java className via
  `kind.includes('class')` matched `class_body` first, defeating the
  receiver tier completely. Plus Kotlin params via wrong field.

### Added — Resolver capabilities

- **Method-chain receiver inference** (`b51c283` + `b4d28a4` + `8b6a447`):
  `x.a().b()` propagates the inner call's return type as the outer's
  receiverType. Column convention shifted across 12 languages so chained
  calls have distinct location keys.
- **Inheritance-aware lookup** (`8d05c4d`): when `Foo.method` isn't directly
  indexed but `Foo extends Bar` and `Bar.method` exists, walk the hierarchy.
  8-deep BFS with cycle protection. Confidence 0.85.
- **Singleton/factory pattern propagation** (`a04487f`):
  `Foo.getInstance().method()` propagates the receiver type when the inner
  call's name matches a known factory (`getInstance`, `instance`, `default`,
  `shared`, `create`, `of`, `newInstance`).
- **Deferred-callee `@CALLEE:` marker** (`b0fc447`, `421dcad`, `b782bc4`,
  `0be7efd`): `const x = factory(); x.method()` resolves cross-file via the
  function's declared return type. Active in TS, Python, Kotlin, Java
  (`var`), C#, Scala.
- **Cross-file value bindings `@IMPORT:` marker** (`39313da`):
  `import { db } from './services'; db.query()` resolves via the source
  file's module-level bindings. New `globalValueBindings` map flows from
  per-file extractor output into the resolver context.
- **Static method detection** (`434508f`): PascalCase receiver with no
  scope-local binding is treated as a class reference. `Logger.warn`,
  `Math.sqrt`, `Console.WriteLine`. Active in 7 languages.
- **Type cast `as Foo`** (`1bcda3a`): the asserted type seeds the
  receiver-type binding. TS and Kotlin.

### Added — Per-language

- **Java** — Spring 4.3+ implicit ctor injection (`46ea2ae`); CDI / Jakarta
  EE / EJB / JAX-RS stereotypes (`@ApplicationScoped`, `@Stateless`, `@Path`,
  etc.) (`1e9bb8d`); bare typed fields enter `diMap` — catches Lombok
  `@RequiredArgsConstructor` (`1e9bb8d`); Maven multi-module test source
  roots + `<sourceDirectory>` overrides + per-repo memoization (`161402f`).
- **Kotlin** — extension functions `fun Foo.bar()` indexed as `Foo.bar`
  (`263c6c6`); noise list expanded to 32 entries (`d5a00aa`).
- **Python** — generic unwrap (`List[Foo]` / `Optional[Foo]` / `Dict[K,V]`)
  (`76a658e`); factory-method init (`__post_init__`, `setUp`, `asyncSetUp`)
  (`76a658e`); FastAPI `Depends()` resolution (`76a658e`); re-exports from
  `__init__.py` barrel files (`9fb99a3`).
- **TypeScript** — JSX/TSX components emit CALLS edges (`4b8131d`).
- **C/C++** — bespoke call-extraction walker (the shared `$CALLEE($$$ARGS)`
  ast-grep pattern returns zero matches for C/C++) (`4104401`); C++ promoted
  to full tier; out-of-class method definitions register className (`fe60a6b`,
  `596c58e`).
- **PHP** — custom call-site walk: laravel/framework went from 10 edges to
  160k+ (`aca8dd6`); receiver-type from typed properties + PHP 8 promoted
  ctor properties (`2e5124f`).
- **Rust** — promoted to full tier with 3-file fixture (`da463b5`).
- **9 langs** — typed function/method param bindings (TS, Kotlin, Go, Rust,
  C#, Scala, Swift, Dart, plus Java methods) (`61491c0`).

### Added — Documentation

- New `docs/SCHEMA.md`: full payload reference for every command.
- `README.md` Features / Schema / Confidence-levels sections refreshed.
- `docs/NEXT-STEPS.md` rewritten to reflect post-0.4.0 state.
- `docs/language-support-matrix.md` regenerated; 17 entries.

### Changed

- **Java promoted from `basic` to `full`** in support matrix.
- **`update.ts`** `tier_distribution` now reflects the merged graph (sum of
  edge tiers across old + new files), not just the re-parsed slice
  (`5bd1dd7`).
- **`context`** resolves slice calls against the full baseline graph (B8 fix
  in `70e177c`).
- Extractor registries unified behind `createLanguageRegistry<T>()` factory
  (`d5e7265`).
- Resolver tier pipeline restructured as declarative `TIERS = [receiver,
  noise, di, class, cascade]` array (`c65620c`).

### Fixed

Six latent extractor bugs that were silently producing wrong / empty data:

| Lang | Bug | Impact when fixed |
|---|---|---|
| **Java** | `className` via `kind.includes('class')` matched `class_body` BEFORE `class_declaration`. Every method indexed as top-level `file::method` instead of `file::Class.method`. Receiver tier silently failed for all methods. | Receiver hits on keycloak: 42 → 126729 (+301641%). Ambig: 0.745 → 0.430. |
| **Java** | `returnType` field is `type`, not `return_type`. Chain pass + deferred-callee couldn't propagate any Java return type. | Deferred-callee + chain receiver inference now functional. |
| **Kotlin** | `returnType` requires structural walk for the `user_type` after `:` token — tree-sitter doesn't expose `field('return_type')`. | Same as Java: enables chain + deferred-callee. |
| **C#** | `returnType` field is `returns`, not `return_type`. | Same. |
| **Go** | `returnType` field is `result`, not `return_type`. | Go chain pass + factory deferred now working. |
| **Kotlin** | `params` via `function_value_parameters` child, not `field('parameters')`. Every Kotlin function had `params: '()'`. | Contract diffs detect parameter changes; prompt format renders signatures correctly. |

Audit complete: TS, Python, Rust, PHP all use field accesses correctly;
Swift / Scala / Dart use custom helper functions. No further bugs in this
class.

### Schema

- New `EdgeTier` type: `'receiver' | 'di' | 'same' | 'import' | 'unique' |
  'ambiguous'`.
- `GraphEdge` gains optional `tier` field. Backward compatible.
- `RawGraph` gains `valueBindings: Map<file, Map<varName, type>>` for
  cross-file deferred resolution.
- `ExtractionResult` gains optional `valueBindings: ExtractedValueBinding[]`.
- Schema version remains **2.0** (no breaking changes; only optional
  additions).

### Validation results (real-repo)

| Repo | Language | Files | Status | Headline |
|---|---|---|---|---|
| sentry | Python | 14059 | 🟢 PASS | resolved 74.5%, ambig 27.4%, receiver 75.9/1k |
| **keycloak** | **Java** | **7657** | **🟢 PASS** | **resolved 94.3%, ambig 43.0%, receiver 1620/1k** (was GAP at 0.745) |
| kotlinx.coroutines | Kotlin | 1105 | 🟡 GAP | ambig 0.683 → 0.663 (-2pp). Lambda-receiver DSL needs stdlib indexing — out of scope. |

### Memory note

Parsing ~7k Java files with ~400k call sites requires `--max-memory 2048`
or higher. Default cap (768 MB) and validator-harness cap (1024 MB) OOM
the resolver phase on keycloak-scale repos.

---

## [0.3.0] — 2026-04-23

Two-session run: hardcode elimination, receiver-type inference, schema v2.0,
real-repo validation, and Fase D smoke validation across 10 languages.

### Breaking Changes

- **Schema v2.0** — `metadata.schema_version` now `"2.0"`. Graph loaders
  refuse newer majors and warn on legacy `"1.0"`. Consumers reading
  `GraphNode.language` must accept canonical registry keys (e.g. `python`,
  `csharp`) instead of ad-hoc display strings.
- `LANGUAGE_SUPPORT` matrix is the new single source of truth for supported
  languages, replacing scattered boolean flags. Downstream tooling that
  inspected `GraphNode.language` casually may see normalized keys.

### Added

- **Schema versioning** — `schema_version` threaded through `ParseMetadata`;
  `parse`, `analyze`, `context`, and library loaders enforce it.
- **Receiver-type tier** — scope-local `const x = new Foo()` inference across
  10+ languages; Python `self.attr` via class attrs + `__init__` typed
  params; Go `x := NewFoo()` factory sniff. Resolver prefers receiver tier
  over name-based cascade (0.95 confidence).
- **Per-language registries** — noise, DI heuristics, capabilities
  (`hasAsync`/`hasExceptions`/`hasDecorators`), receiver-type inference. No
  global hardcoded sets remain.
- **Statistical `ambiguousNoise`** — threshold derived from symbol table,
  not a hardcoded list.
- **Alternatives on ambiguous edges** — `alternatives[]` populated so LLM
  reviewers see candidate targets. 99.4% coverage on ambiguous calls.
- **Cyclomatic complexity** — populated in all 14 extractors; threaded
  through `ExtractedFunction` and used by risk scoring (LoC fallback for
  legacy graphs).
- **Configurable risk weights** — `--risk-config` accepts object or path.
- **`tier_distribution` metadata** — surfaces resolver confidence mix per
  repo (receiver / di / same / import / unique / ambiguous / noise /
  ambiguousNoise).
- **Member-call extraction** — Java, Dart, Python now capture `x.method()`.
- **Language support matrix** — `src/languages/support-matrix.ts` +
  `docs/language-support-matrix.md`. Tiers: `full` / `basic` /
  `experimental`. CI gate asserts per-language baselines
  (`tests/integration/language-coverage.test.ts`).
- **Fase D validation harness** — `scripts/validate-language.ts` produces
  per-language markdown reports in `docs/language-validation/`.
- **Full-tier promotion** — 3 → 8 full-tier languages: TypeScript, Python,
  Go (already full), plus C#, Swift, Scala, Dart, Elixir (validated on
  serilog, swift-package-manager, mill, quiver-dart, phoenix).

### Changed

- **Resolver order** — receiver-type tier runs before noise filter
  (symbol-table-guarded) so user-domain calls don't get dropped.
- **Pre-computed `GraphIndex`** — risk and blast-radius no longer do
  linear scans.
- **Contract diff rendering** — token-level diff for long params/return
  types, plus whitespace/format normalization to eliminate false
  positives.
- **ReviewFocus XML** — one focus per function with combined concerns
  (was one per concern → duplicates).
- **`GraphNode.language`** — normalized to canonical registry keys.
- **Batch reducer** — grows back after memory pressure clears; yields
  only on `shrink` action (not on hold-at-floor).

### Fixed

- `--max-memory` now throttles correctly (floor was 5, reducer stalled).
  Sentry RSS: 1872MB → 747MB at `--max-memory 512`.
- `diff --base <ref>` now reads base-ref content via `git show` instead
  of comparing HEAD against HEAD. Sentry `HEAD~5`: 0 → 18 changes.
- `search --limit` now respected by `--callers-of` / `--callees-of`;
  added `returned` field so consumers can detect truncation.
- `test_gaps` array aligned with risk score (was semantic mismatch).
- Whitespace-only diffs no longer produce false-positive contract
  changes.
- Elixir cyclomatic complexity: strict McCabe for `case`/`cond`/`with`/
  `try` (was double-counting).

### Validation

- Real-repo runs on `projects-trd/sentry-greptile-test` (779MB, 14k
  files), `calcom-greptile-test` (1GB), `grafana-greptile-test` (1.2GB),
  `keycloak-greptile-test` (801MB), `discourse-greptile-test` (432MB).
- Fase D smoke validation on 10 registered languages:
  - 🟢 PASS: rust (tokio), csharp (serilog), cpp (flatbuffers), swift
    (swift-package-manager), dart (quiver-dart), scala (mill), elixir
    (phoenix).
  - 🟡 GAP: kotlin (ambigRatio 0.683 — Kotlin method-name reuse), c
    (receiver-type: none), php (call-site extractor too thin: 10 edges
    across 28508 functions in laravel).
- All 1057 tests pass; 8/8 full-tier CI baselines pass.

### Known Limitations (non-blocking)

- PHP call-site extraction too thin — needs investigation.
- Rust and C++ real-repo PASS but fixtures too small for CI baselines;
  stay at `basic` until fixtures are beefed up.
- Kotlin and Java use `@Inject`/`@Autowired` in practice — not parsed.
- Ruby large-repo parse slow (~12 min on discourse 11k files) — ast-grep
  Ruby grammar bottleneck.
- Multi-module Maven import resolution ~2% on keycloak.
