# Use the local graph from MCP

Ambiance MCP 0.6.0 installs the CLI 0.9.0 runtime. Configure your client using the [README](../README.md#connect-your-mcp-client). Build the graph with the CLI and pass the same project root to `local_explore`. Set `USE_LOCAL_EMBEDDINGS=false` in the server environment to use deterministic retrieval.

```powershell
$project = 'D:\Dev\my-project'
npx -y @jackjackstudios/ambiance-cli@0.9.0 graph build --project-path $project --json
npx -y @jackjackstudios/ambiance-cli@0.9.0 graph status --project-path $project --json
```

Use the same user and `AMBIANCE_HOME` for the build and server. After edits run the CLI's `graph sync` command with the same root. MCP reads the index and cannot initiate a build. The cloud graph tool is separate.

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
