# Use the local graph from MCP

Ambiance MCP 0.7.0 installs the CLI 0.10.0 runtime. Configure your client using the [README](../README.md#connect-your-mcp-client). Build the graph with the CLI and pass the same project root to `local_explore`. Set `USE_LOCAL_EMBEDDINGS=false` in the server environment to use deterministic retrieval.

```powershell
$project = 'D:\Dev\my-project'
npx -y @jackjackstudios/ambiance-cli@0.10.0 graph build --project-path $project --json
npx -y @jackjackstudios/ambiance-cli@0.10.0 graph status --project-path $project --json
```

Use the same user and `AMBIANCE_HOME` for the build and server. After edits run the CLI's `graph sync` command with the same root. MCP reads the index and cannot initiate a build. The cloud graph tool is separate.

## Languages

Both packages use the same parser set. After upgrading, run `graph sync` on older indexes.
For Python, try the following `local_explore` requests with a matching project root.

```jsonl
{"action":"graphStatus"}
{"action":"inspect","mode":"auto","query":"order_total"}
{"action":"graph","relation":"callers","symbol":"order_total","filePath":"src/shop/billing.py"}
{"action":"graph","relation":"impact","symbol":"Cart.checkout","depth":3}
```

The graph uses local Python source and needs no Python process or embedding model. It follows static imports, aliases and direct calls. Runtime dispatch, star imports and environment-specific module paths can leave gaps. Use `filePath` to disambiguate an anchor while searching across files. A ref created with `scope` restricts traversal to that scope. Sync after edits with the same CLI build.

The runtime advertises `javascript`, `typescript`, `python`, `go`, `rust`, `csharp`, `cpp` and `c`. Try the same queries with a Go function, Rust module function, C# method like `Shop.Cart.Total`, or C/C++ function. The graph follows direct calls and straightforward imports or quoted headers where the target is unique. Overloads, macros, build flags, dynamic dispatch and runtime type inference can leave gaps. Use source search for those cases and for Java, PHP and Ruby. The separate `follow definition` action has narrower language coverage.

### Reading Python declarations

Use qualified Python names to distinguish methods on different classes. For example, send this request to `local_explore` with your project path.

```json
{
  "action": "read",
  "filePath": "src/shop.py",
  "symbol": "Cart.total",
  "harnessMode": "fixed",
  "harnessId": "shop-1"
}
```

When space permits, Python excerpts include the file’s last valid line number (`fileEnd`). A named read can include up to four static `localCallers` in the same file. Fixed P0 rejects out-of-bounds ranges and reports the valid limit for retries. A complete `prepareEdit` preview checks whether the proposed changes introduce a Python parse error in a previously parseable file. This is a separate, read-only operation. Run project tests to check behavior.

## Call local_explore

Source excerpts preserve the original line breaks, even on Windows. Check the lineEnding field and copy both characters of each CRLF. For exact replacements, prepareEdit returns read-only previews with old and new text aligned to the file's LF or CRLF convention. Mixed files require literal text. Keep the original file hash for stale-source checks.

Each line is a separate example with the project resolved from a single MCP workspace root. Add `projectPath` if needed. Replace the example ref with one from the same project's graph result.

```jsonl
{"action":"graphStatus"}
{"action":"inspect","mode":"graph","query":"queueJob","maxLines":12}
{"action":"graph","ref":"<returned ref>","relation":"callers"}
{"action":"graph","symbol":"queueJob","relation":"path","toSymbol":"queueFlush","depth":3}
{"action":"graph","symbol":"queueJob","relation":"impact","depth":2}
{"action":"discover","mode":"graph","query":"prevent duplicate scheduler jobs","maxTargets":5}
```

Use one source locator, either `symbol` with optional `filePath` or a graph `ref`. A path also requires one destination, `toSymbol` or `toRef`. Other relations include `callees` and `references`. Ambiguity returns candidate refs. Select an anchor before asking for impact. The maximum depth is three. Use `scope` or `evidenceScope=implementation` to restrict the workspace graph. Implementation scope excludes test candidates.

The response keeps live excerpts in `data.evidence`. Join relationship endpoints, test candidates and path IDs to `data.targets`. Multiple sites may share endpoints. Columns are zero-based and lines are one-based. Static relationships cannot establish runtime reachability. New callers may exist since the last sync. Check `metadata.graph` for generation, coverage, truncation and status. A missing or stale index yields a next action. `AMBIANCE_GRAPH=off` disables graph use. Leave the default explicit routing in place for normal search and discovery.

### Optional graph navigation

Set `AMBIANCE_MCP_TOOLS=graph` to expose `local_graph` alongside `local_explore`.
Restart the server after changing the environment. `AMBIANCE_GRAPH=off` disables
access even when the graph group or all groups are selected. A graph tool call
uses the same task budget as a normal lookup. Supply a query or a relationship.

```jsonl
{
  "harnessId": "cart-12",
  "query": "cart total calculation"
}
```

```json
{ "harnessId": "cart-12", "symbol": "calculateTotal", "relation": "callers" }
```

For `local_graph`, choose callers, callees, references, dependencies, impact or path.
The original `local_explore` interface still accepts these relations with `action=graph`.
Supply either a symbol (optionally with a file path) or a ref to a named declaration
from this fixed task. For a path, add a destination with `toSymbol` or `toRef`.
A lexical declaration ref must still match the indexed file, source hash, symbol and
declaration line. The runtime preserves the original scope. If the ref points to a raw
line range or ambiguous declaration, inspect a symbol or provide its name and path.

For graph-ranked inspection or discovery, request `mode=graph` explicitly. Use
`action=graphStatus` to inspect availability. These actions require a graph built by the CLI.
Reads using graph refs verify the graph generation and source. Static relationships may be
incomplete. No embeddings are required. The host can disable the graph with
`AMBIANCE_GRAPH=off`.

## Automatic routing

After a CLI graph build, use `mode=auto` on a single discovery or inspection. The server can also set `AMBIANCE_GRAPH=auto` to route eligible requests without a mode. Explicit modes still take precedence. Standard clients that omit the mode retain lexical discovery unless the host has enabled automatic routing.

```jsonl
{"action":"discover","mode":"auto","query":"Where are queueJob and queueFlush implemented?","maxTargets":2}
{"action":"inspect","mode":"auto","query":"schedule a pending flush"}
{"action":"graph","relation":"dependencies","symbol":"queueJob","depth":2}
{"action":"discover","mode":"graph","graphBackend":"index","query":"prevent duplicate scheduler jobs"}
```

Exact names skip inference. Descriptions can use the local CLI semantic index when enabled and lexical evidence is weak. If the graph is missing or stale, automatic mode falls back to ordinary discovery. Check `data.metadata.graph` for the selected route, fallback reason and actual semantic usage. Inspect a new result before following a reference after edits. References survive an unchanged sync. Both old and short references work with the paired runtime.

The last example requires `USE_LOCAL_EMBEDDINGS=true` and a compatible local CLI index prepared separately for the same profile. If no matching semantic index is ready the graph still returns lexical results and reports `indexStatus`. `mode=graph` without a backend always skips inference.

Contributors can run `node --test tests/mcp/graph.test.cjs` after building MCP. The test uses the pinned CLI runtime.

`local_explore` supports caller hints for Python reads by name and by file path with a line range. A range may include two `localCallers` with the qualified callee, caller symbol and call-site line. The first unseen caller can include a `callerContext` window of up to three lines for a range or six for a named read. Follow that caller to check the full control flow.

In fixed P0, graph inspection at 2,000 tokens or more uses the requested line limit on the first hit and preserves later declarations that fit. Long secondary matches get up to 16 lines. Smaller budgets also cap the first hit at 26 lines. Literal search favors complete medium-sized declarations and focuses long matches around the literal. Use a returned ref or explicit range when you need more. The paired runtime keeps the six-call limit.

An optional `editAnchor.old` is verified unique in the entire current file. If an ambiguous selection has an `anchorRange`, read those lines for more context. Copy exact line endings in both `old` and `new`, using `\r\n` in JSON for CRLF. Check callers and preserve diagnostics. Use unique text within one excerpt or include the exact `gapBefore.separator` when joining across blank lines. These hints share the original response budget and expire when the source changes.

### Reading Go, Rust, C#, C++ and C

Use `local_explore` with `action: "read"` and a file path plus a symbol or line range. The paired CLI runtime uses the graph grammar even before you build an index. For ambiguous names, select the intended lines. A read can show `fileEnd`, statically resolved `localCallers` and a short `callerContext` from the same file. Use `graph` to follow calls across files.

```json
{
  "action": "read",
  "harnessId": "fees",
  "harnessMode": "fixed",
  "filePath": "src/fees.go",
  "symbol": "Order.Total"
}
```

With fixed P0, optional `editContext` entries can point to a local function signature (`callDefinition`) or provide the exact next lines of a multiline call (`argumentContinuation`). They share the original response budget. An explicit `prepareEdit` checks the combined syntax of complete replacements and rejects a newly introduced parse error. Existing parse errors remain repairable. Run the project build and tests to check behavior.

Use the same CLI build for all readers of an index. Run `ambiance graph sync` to upgrade to schema 6 and request fresh refs. For C#, a method with two conditional signatures and a shared body can be read by name when both signatures parse with matching member and parameter names. A read shows both alternatives. Calls with explicit generic arguments can link to an unambiguous method. The parser recognizes some common C and C++ export annotations and guarded linkage wrappers. Conditional compilation, overloads and dynamic dispatch can still leave gaps.

Fixed P0 retains the six-call limit. Source excerpts omit full file hashes and keep refs for follow-up reads. Validation still checks the full source hash internally. Partial previews can trim repeated lines at either end, and the edit reminder shortens on subsequent calls. Explicit reads that include new lines keep the original requested range.

### Discovery and edit checks

Begin a fixed task with `local_explore`, `action=inspect`, `mode=auto` and a short query. During the first two calls, `related` can list verified immediate callers and possible C# interfaces in scope. Match each entry's `targetId` to its target. Use its file and line to request exact source if needed.

With `AMBIANCE_GRAPH=auto`, a first multi-word literal search that misses may include graph suggestions in that same call. The response distinguishes `outcome=related` and `literalOutcome=no_matches`. Use lexical mode or a batch of literals for strict search. The six-call limit still applies.

Check `editContext` for signature, interface and table hints. Send complete replacements to `prepareEdit` together. Optional `checks` flag possible C# call arity or interface-member mismatches and changed counts in fixed-size Rust tables. These are best-effort checks on the submitted files. A ready preview can still contain warnings. Compile and test the applied edits.

## Validate a saved edit

Fixed P0 clips direct file reads with a valid start at the end of the file. Inspect `rangeRecoveries` for the requested and actual end. On the first discovery, less certain graph hits get shorter previews. Use the ref to expand them.

After your editor saves, a subsequent unscoped lookup can include `postEdit.checks`. An integration can call `local_explore` immediately after a file change with `{"action":"checkEdits","harnessId":"price-fix"}`. Reuse the same project and task ID as the earlier reads. This check takes no locators, returns no source, and leaves the exploration budget unchanged. Forward relevant warnings to the model in the current turn.

Review `tracked`, `checked`, `changed` and `partial`. The runtime tracks at most 12 eligible files seen by unscoped lookups or direct reads. The checks can catch syntax regressions, some C# interface and call mismatches and changed literal counts in fixed-size Rust tables. They cannot validate unseen files or establish that the code builds.

### Optional Python edit context

With the paired runtime and fixed P0, a Python read or an automatic literal-search read can include `editContext` on an excerpt. Check `constructor` and `memberUse` for signature changes and forwarded options. Use `exceptionImport` and `baseImport` to check bindings. An `argumentContinuation` shows up to four lines after a selection that ends inside a call. A `collection` points to the bounds of a rule table.

All line numbers are one-based in the same file. Hints use the existing source snapshot and response budget. Scoped graph refs omit these checks. Check the relevant code before editing, especially for dynamically dispatched calls. For `inspect`, send only `query`. For multiple literals, use `search` with `queries`.
