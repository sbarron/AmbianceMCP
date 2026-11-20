# Contributing

Ambiance CLI is the owner of project intelligence. Make retrieval, indexing,
embedding, AST, and handoff changes in the adjacent AmbianceCLI project. Its
supported `@jackjackstudios/ambiance-cli/runtime` export is the adapter boundary.

This project owns `src/index.ts`, `src/cli.ts`, and `src/mcp/`: MCP transport,
tool schemas, response projection, and budgets. Older engine sources and tests
remain as historical reference and are excluded from this build and npm package.
Do not add new retrieval logic to them.

The active adapter suite uses Node's built-in test runner. Historical engine
tests and Jest configuration are retained as reference, outside the supported
adapter checks; their development tooling is owned by the CLI project.

## Building from source

With Node.js 22 or newer, run these commands from the MCP checkout. The lockfile
pins the CLI runtime and its registry integrity.

```powershell
npm ci
npm run build
```

For a local MCP client configuration, replace the published `npx` command in
the [README](README.md) with `node` and the absolute path to
`AmbianceMCP/dist/src/cli.js` in `args`.

When developing before the matching CLI is published, build the adjacent CLI
checkout and set `AMBIANCE_CLI_RUNTIME_PATH` to its absolute
`dist/src/runtime/api.js` path in the server environment. This explicit development
override is used lazily and checks the same runtime API and Qwen capability as the
installed dependency. Do not publish the Qwen-default adapter with the older CLI
dependency still pinned; package acceptance must use the matching runtime.

## Testing with Codex

From this checkout, launch the locally built server with:

```powershell
.\scripts\start-codex-ambiance.ps1
```

The launcher selects the local MCP build for that Codex session. It uses
`AMBIANCE_CLI_RUNTIME_PATH` when set, then the adjacent built AmbianceCLI
checkout when available. Otherwise the adapter loads its package dependency.
Qwen/BM25 is the default. Set `USE_LOCAL_EMBEDDINGS=false` in the calling shell
to test deterministic context. Use `/mcp` to inspect the connection. From
another worktree, invoke the launcher by its absolute path to keep the caller's
directory as the project.

To enable adviser tools in PowerShell 7, supply a key if it is not already set,
then select the model and reasoning effort:

```powershell
$env:OPENAI_API_KEY = Read-Host -MaskInput 'OpenAI API key'
$env:AMBIANCE_MCP_TOOLS = 'ai'
$env:OPENAI_BASE_MODEL = 'gpt-6-luna'
$env:OPENAI_REASONING_EFFORT = 'medium'
.\scripts\start-codex-ambiance.ps1
```

The launcher forwards the key by name and configures both Ambiance model slots
with the selected adviser. Use `gpt-6.1-terra` for Terra. Its AI defaults are Luna
and medium effort; these launcher defaults are separate from runtime defaults
and Codex's own model settings. Reconnect after changing configuration.

## Validation and release

Required adapter checks:

```powershell
npm run check
npm run test:release -- <absolute-path-to-cli-tarball> <absolute-path-to-mcp-tarball>
```

Pack MCP after its build with `npm pack --ignore-scripts --pack-destination <directory>`.
Acceptance compares a supplied MCP archive with the current build and installs the
supplied file. With only a CLI archive, it retains the MCP archive beside the
report in a content-specific directory. Set `AMBIANCE_RELEASE_REPORT` to select
the report path. It records both archive paths and checksums, and checks npm's
consumer lockfile against both archives.

Once the CLI is published, append `--registry-cli` to the release check. The
consumer installs the MCP tarball alone and resolves its pinned CLI through npm.
The check compares the published CLI integrity with the supplied CLI tarball
before exercising the installed adapter.

For a CLI runtime change, also run its build, skill verification, and full test
suite. Add meaningful coverage for changed protocol behavior. The MCP tests cover
schemas, false-success errors, concurrent calls, cancellation, response budgets,
and real stdio calls against the installed runtime.

Preserve the existing executable name and local tool names. Keep model loading and
provider checks out of startup. Use stderr for diagnostics; stdout is JSON-RPC only.
Validate structured output, and count both response representations when applying
budgets. State truncation and degraded retrieval explicitly.

Publish release candidates with the explicit `rc` tag. The source-checkout
prepublication check rejects prereleases under `latest`. npm skips that hook
when publishing a tarball, so always pass `--tag rc` for tested candidate tarballs.
Publish the tested CLI tarball first, then MCP. Release acceptance does not publish
packages or establish live provider or customer acceptance.
