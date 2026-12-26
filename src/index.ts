/** MCP transport only. Retrieval, indexing, providers, and handoffs live in AmbianceCLI. */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type {
  RuntimeOperation,
  RuntimeRequestOptions,
} from '@jackjackstudios/ambiance-cli/runtime';
import { describeTool, selectTools } from './mcp/tools';
import { errorResult, successResult } from './mcp/response';
import * as path from 'path';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolveMcpEnvironment } from './mcp/profile';

const { version } = require('../../package.json');
// Older pinned CLIs only understand JS/TS. Explicit graph queries should
// distinguish an unsupported file from a supported file with no matches.
const graphExtensions: Record<string, string> = {
  '.py': 'python',
  '.go': 'go',
  '.rs': 'rust',
  '.cs': 'csharp',
  '.cc': 'cpp',
  '.cpp': 'cpp',
  '.cxx': 'cpp',
  '.hpp': 'cpp',
  '.hh': 'cpp',
  '.hxx': 'cpp',
  '.c': 'c',
  '.h': 'c',
};
const implementationExcludes = [
  ...[
    'test',
    'tests',
    '__tests__',
    'spec',
    'specs',
    'docs',
    'changelogs',
    'examples',
    'demo',
    'demos',
    'benches',
    'benchmarks',
    'fixtures',
    'type-definitions',
  ].flatMap(directory => [`${directory}/**`, `**/${directory}/**`]),
  ...['*.d.ts', '*.d.mts', '*.d.cts', '*.spec.*', '*.test.*', '*.md', '*.mdx', '*.rst'].flatMap(
    file => [file, `**/${file}`]
  ),
];
export type RuntimeExecutor = (
  operation: RuntimeOperation,
  args: Record<string, any>,
  options?: RuntimeRequestOptions
) => Promise<any>;

export class AmbianceMCPServer {
  private readonly server: Server;
  private readonly tools;
  private readonly execute: RuntimeExecutor;
  private readonly env: NodeJS.ProcessEnv;
  private runtime?: typeof import('@jackjackstudios/ambiance-cli/runtime') & {
    disposeRuntime?: () => Promise<void>;
    runtimeCapabilities?: {
      structuredEvidence?: boolean;
      explorationHarness?: number;
      postEditChecks?: number;
      editAssistance?: number;
    };
  };

  constructor(execute?: RuntimeExecutor, env: NodeJS.ProcessEnv = process.env) {
    this.env = resolveMcpEnvironment(env);
    if (execute) this.execute = execute;
    else {
      // Startup-only process configuration. Never change the profile per request.
      for (const key of ['AMBIANCE_LOCAL_PROFILE', 'USE_LOCAL_EMBEDDINGS', 'AMBIANCE_QWEN_IDLE_MS'])
        if (this.env[key] !== undefined) process.env[key] = this.env[key];
      this.execute = async (operation, args, options) => {
        if (!this.runtime) {
          // A local checkout can be exercised before publishing its matching CLI package.
          const runtime = this.env.AMBIANCE_CLI_RUNTIME_PATH
            ? require(path.resolve(this.env.AMBIANCE_CLI_RUNTIME_PATH))
            : await import('@jackjackstudios/ambiance-cli/runtime');
          if (runtime.runtimeApiVersion !== 1)
            throw new Error(
              'Unsupported Ambiance CLI runtime API. Install the compatible CLI dependency.'
            );
          if (
            this.env.AMBIANCE_LOCAL_PROFILE === 'qwen3' &&
            !runtime.runtimeCapabilities?.localRetrievalProfiles?.includes('qwen3')
          )
            throw new Error(
              'The CLI runtime does not support qwen3. Install a CLI runtime with the Qwen profile, or set AMBIANCE_LOCAL_PROFILE=default for lightweight retrieval.'
            );
          this.runtime = runtime;
        }
        if (
          operation === 'explore' &&
          (args.harnessMode === 'assist' ||
            args.action === 'inventory' ||
            args.action === 'prepareEdit' ||
            args.edits !== undefined ||
            args.offset !== undefined) &&
          this.runtime!.runtimeCapabilities?.editAssistance !== 1
        )
          throw Error(
            'File inventory and edit assistance require a matching CLI runtime with editAssistance v1.'
          );
        if (
          operation === 'explore' &&
          args.action === 'checkEdits' &&
          this.runtime!.runtimeCapabilities?.postEditChecks !== 1
        )
          throw Error('checkEdits requires a matching CLI runtime with postEditChecks v1.');
        if (operation === 'explore' && args.harnessMode !== undefined) {
          if (args.harnessId === undefined) throw Error('harnessMode requires a harnessId');
          if ((this.runtime!.runtimeCapabilities?.explorationHarness ?? 0) < 2)
            throw Error(
              'Selecting harnessMode requires a CLI runtime with exploration harness v2.'
            );
        }
        if (
          operation === 'explore' &&
          (args.harnessId !== undefined ||
            (args.action === 'search' && args.queries !== undefined)) &&
          !this.runtime!.runtimeCapabilities?.explorationHarness
        )
          throw Error(
            'Use a CLI runtime with exploration harness support for task budgets or batched literal search.'
          );
        if (
          operation === 'explore' &&
          (args.action === 'evidence' || args.relation === 'definition') &&
          !this.runtime!.runtimeCapabilities?.structuredEvidence
        )
          throw new Error(
            'This action requires a CLI runtime with structured evidence. Install the matching CLI build or set AMBIANCE_CLI_RUNTIME_PATH to its runtime API.'
          );
        if (
          operation === 'explore' &&
          (args.mode === 'graph' ||
            args.mode === 'auto' ||
            args.action === 'graph' ||
            args.action === 'graphStatus')
        ) {
          const graph = (
            this.runtime!.runtimeCapabilities as
              | {
                  localCodeGraph?: {
                    version: number;
                    operations: string[];
                    autoRouting?: boolean;
                    languages?: string[];
                  };
                }
              | undefined
          )?.localCodeGraph;
          if (
            graph?.version !== 1 ||
            (args.mode === 'auto' && !graph.autoRouting) ||
            (args.graphBackend !== undefined &&
              !(graph as { backends?: string[] }).backends?.includes(args.graphBackend)) ||
            !graph.operations?.includes(args.action === 'graph' ? args.relation : args.action)
          )
            throw Error(
              'This action requires a CLI runtime with local code graph support. Install the matching CLI build or set AMBIANCE_CLI_RUNTIME_PATH.'
            );
          if (args.action === 'graph' || args.mode === 'graph') {
            for (const value of [args.filePath, args.scope]) {
              if (typeof value !== 'string') continue;
              const ext = path.extname(value).toLowerCase();
              const language = graphExtensions[ext];
              if (language && !graph.languages?.includes(language))
                throw Error(
                  'The configured Ambiance CLI runtime cannot index ' +
                    ext +
                    ' files. Set AMBIANCE_CLI_RUNTIME_PATH to a compatible runtime and rebuild the graph, or use lexical search.'
                );
            }
          }
          if (args.action === 'graphStatus') {
            const result = await this.runtime!.executeRuntime(operation, args, options);
            if (result?.metadata?.graph)
              result.metadata.graph.languages = graph.languages ?? ['javascript', 'typescript'];
            return result;
          }
        }
        return this.runtime!.executeRuntime(operation, args, options);
      };
    }
    this.tools = selectTools(this.env);
    this.server = new Server(
      { name: 'ambiance-mcp', version },
      {
        capabilities: { tools: {} },
        instructions:
          "Use the task's repository or worktree. Pass its absolute path as projectPath on project calls, including reads and follows. If needed, run git rev-parse --show-toplevel in the task's working directory. Update projectPath when switching repositories. You can omit it when the client shares a single workspace root. If asked to choose a root, retry the same call with the task's path. " +
          (!this.tools.some(tool => tool.name === 'local_graph')
            ? ''
            : 'Use local_graph for cross-file questions. A query finds source, and a symbol with relation=callers finds affected code. ') +
          'Use local_explore for literal search, reads and follow-ups. Reuse refs to read source. Verify call wiring and re-search after edits.',
      }
    );
    this.server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: this.tools.map(describeTool) as any,
    }));
    this.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: input = {} } = request.params;
      const tool = this.tools.find(t => t.name === name);
      if (!tool)
        return errorResult(
          name,
          'UNKNOWN_TOOL',
          `Unknown or disabled tool: ${name}. Check tools/list and AMBIANCE_MCP_TOOLS.`
        );
      const parsed = tool.schema.safeParse(input);
      if (!parsed.success)
        return errorResult(
          name,
          'INVALID_ARGUMENTS',
          parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; '),
          typeof input.maxTokens === 'number' && Number.isFinite(input.maxTokens)
            ? input.maxTokens
            : 3000
        );
      const args: Record<string, any> = parsed.data;
      if (name === 'local_graph') {
        if (args.query !== undefined) {
          if (
            args.relation ||
            args.symbol ||
            args.ref ||
            args.filePath ||
            args.toRef ||
            args.toSymbol ||
            args.depth !== undefined ||
            args.maxTargets > 5
          )
            return errorResult(
              name,
              'INVALID_ARGUMENTS',
              'Use a query with up to five targets or a relationship with a declaration.',
              args.maxTokens
            );
          args.action = 'inspect';
          args.mode = 'graph';
        } else {
          args.action = 'graph';
        }
      }
      const responseBudget =
        tool.operation === 'explore' ? Math.min(64000, args.maxTokens * 4 + 1024) : args.maxTokens;
      if (
        tool.operation === 'grep' &&
        ![args.pattern, args.rulePath, args.ruleYaml, args.ruleJson].some(Boolean)
      ) {
        return errorResult(
          name,
          'INVALID_ARGUMENTS',
          'Supply pattern, rulePath, ruleYaml, or ruleJson.',
          args.maxTokens
        );
      }
      let onAbort: (() => void) | undefined;
      try {
        const { contextTokens, evidenceScope, ...runtimeArgs } = args;
        const usesWorkspace =
          tool.group !== 'cloud' &&
          !(
            tool.operation === 'embeddings' &&
            ['get_workspace', 'list_projects', 'delete_project', 'project_details'].includes(
              args.action
            )
          );
        if (usesWorkspace) {
          try {
            runtimeArgs.projectPath = await this.resolveProjectPath(
              args.projectPath,
              extra.signal,
              extra.requestId
            );
          } catch (error) {
            if (extra.signal.aborted)
              throw Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
            return errorResult(
              name,
              'PROJECT_PATH_REQUIRED',
              error instanceof Error ? error.message : String(error),
              responseBudget
            );
          }
          try {
            const info = await stat(runtimeArgs.projectPath);
            if (!info.isDirectory()) throw new Error('Path is not a directory');
          } catch (error) {
            if (extra.signal.aborted)
              throw Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
            const reason =
              (error as NodeJS.ErrnoException).code === 'ENOENT'
                ? 'Path does not exist'
                : error instanceof Error
                  ? error.message
                  : String(error);
            return errorResult(
              name,
              'PROJECT_PATH_INVALID',
              `${reason}: ${runtimeArgs.projectPath}`,
              responseBudget
            );
          }
        }
        if (extra.signal.aborted)
          throw Object.assign(new Error('Request cancelled'), { name: 'AbortError' });
        const cancelled = new Promise<never>((_, reject) => {
          onAbort = () =>
            reject(Object.assign(new Error('Request cancelled'), { name: 'AbortError' }));
          extra.signal.addEventListener('abort', onAbort, { once: true });
        });
        if (tool.operation === 'context' && contextTokens !== undefined)
          runtimeArgs.maxTokens = contextTokens;
        if (tool.operation === 'context' && evidenceScope === 'implementation')
          runtimeArgs.excludePatterns = [
            ...new Set([...(runtimeArgs.excludePatterns ?? []), ...implementationExcludes]),
          ];
        if (tool.operation === 'explore') {
          runtimeArgs.maxEncodedChars = responseBudget * 4 - 1024;
          if (args.action === 'inspect' && args.queries !== undefined)
            return errorResult(
              name,
              'INVALID_ARGUMENTS',
              'Use one query for inspect. For multiple literals, use search with queries.',
              responseBudget
            );
          if (args.graphBackend !== undefined && args.mode !== 'graph')
            return errorResult(
              name,
              'INVALID_ARGUMENTS',
              'graphBackend requires mode=graph.',
              responseBudget
            );
          if (args.action === 'search' && Boolean(args.query) === Boolean(args.queries))
            return errorResult(
              name,
              'INVALID_ARGUMENTS',
              'Search requires either query or queries.',
              responseBudget
            );
          const isGraph = args.action === 'graph';
          const pathQuery = args.relation === 'path';
          const graphOnly = ['callers', 'callees', 'impact', 'path'];
          const invalidGraph =
            ![...graphOnly, 'references', 'dependencies'].includes(args.relation) ||
            Boolean(args.symbol) === Boolean(args.ref) ||
            (args.ref && args.filePath) ||
            args.query ||
            args.mode ||
            (pathQuery
              ? Boolean(args.toSymbol) === Boolean(args.toRef)
              : args.toSymbol || args.toRef);
          if (
            ((args.mode === 'graph' || args.mode === 'auto') &&
              !['inspect', 'discover'].includes(args.action)) ||
            (args.mode === 'auto' &&
              (!args.query || args.queries || args.sessionId || args.reranker)) ||
            (isGraph && invalidGraph) ||
            (!isGraph &&
              (args.depth !== undefined ||
                args.toSymbol ||
                args.toRef ||
                graphOnly.includes(args.relation)))
          )
            return errorResult(
              name,
              'INVALID_ARGUMENTS',
              'Use a single graph anchor and a destination only for path.',
              responseBudget
            );
          if (
            (args.action !== 'evidence' &&
              (args.reranker !== undefined || args.query?.length > 300)) ||
            (args.action === 'evidence' && (!args.query || args.mode || args.queries)) ||
            (args.relation === 'definition' && (args.action !== 'follow' || !args.query))
          )
            return errorResult(
              name,
              'INVALID_ARGUMENTS',
              'Use a single query for evidence, up to 300 characters for other actions, and an identifier query to follow a definition.',
              responseBudget
            );
          if (evidenceScope !== undefined) {
            if (
              !['inventory', 'prepareEdit', 'discover', 'evidence', 'graph'].includes(
                args.action
              ) &&
              args.mode !== 'graph' &&
              args.mode !== 'auto'
            )
              return errorResult(
                name,
                'INVALID_ARGUMENTS',
                'evidenceScope only applies to discover, evidence, inventory, prepareEdit or graph lookup',
                responseBudget
              );
            runtimeArgs.evidenceScope = evidenceScope;
          }
        }
        const result = await Promise.race([
          this.execute(tool.operation, runtimeArgs, { signal: extra.signal }),
          cancelled,
        ]);
        if (
          tool.operation === 'explore' &&
          evidenceScope === 'implementation' &&
          result?.metadata?.evidenceScope !== evidenceScope
        )
          throw new Error(
            'This CLI runtime did not apply implementation scope. Use a matching CLI build or omit evidenceScope to search all files.'
          );
        return successResult(name, result, responseBudget, {
          projectPath: runtimeArgs.projectPath,
          format: args.format || 'index',
        });
      } catch (error) {
        return errorResult(
          name,
          error instanceof Error && error.name === 'AbortError' ? 'CANCELLED' : 'EXECUTION_FAILED',
          error instanceof Error ? error.message : String(error),
          responseBudget
        );
      } finally {
        if (onAbort) extra.signal.removeEventListener('abort', onAbort);
      }
    });
  }

  private async resolveProjectPath(
    projectPath: string | undefined,
    signal: AbortSignal,
    requestId: number | string
  ): Promise<string> {
    if (projectPath && path.isAbsolute(projectPath)) return path.resolve(projectPath);
    if (!this.server.getClientCapabilities()?.roots) {
      return path.resolve(projectPath || this.env.WORKSPACE_FOLDER || process.cwd());
    }
    // Read the current folders on demand. A single connection can change workspaces.
    const { roots } = await this.server.listRoots(
      {},
      {
        relatedRequestId: requestId,
        signal,
        timeout: 5000,
      }
    );
    const folders = [...new Set(roots.map(root => path.resolve(fileURLToPath(root.uri))))];
    if (!folders.length) throw new Error('The client reported no workspace folders.');
    if (folders.length > 1)
      throw new Error(`The client has multiple workspace folders: ${folders.join(', ')}`);
    return path.resolve(folders[0], projectPath || '.');
  }

  // Kept as a no-op for callers of the old startup API. No provider probes or indexing at startup.
  async initializeAsync(): Promise<void> {}
  static dispose(): void {}
  async connect(transport: Transport): Promise<void> {
    await this.server.connect(transport);
  }
  async start(): Promise<void> {
    await this.connect(new StdioServerTransport());
    // A persistent local encoder holds stdio pipes. Release it when the host
    // disconnects, even if the host does not send a termination signal.
    process.stdin.once('end', () => {
      this.close().catch(error => process.stderr.write(String(error) + '\n'));
    });
  }
  async close(): Promise<void> {
    try {
      await this.server.close();
    } finally {
      await this.runtime?.disposeRuntime?.();
    }
  }
}

if (require.main === module) {
  const server = new AmbianceMCPServer();
  const stop = () => {
    server.close().catch(error => process.stderr.write(`${String(error)}\n`));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  server.start().catch(error => {
    process.stderr.write(`${String(error)}\n`);
    process.exitCode = 1;
  });
}
