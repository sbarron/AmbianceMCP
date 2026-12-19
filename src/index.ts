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
  };

  constructor(execute?: RuntimeExecutor, env: NodeJS.ProcessEnv = process.env) {
    this.env = resolveMcpEnvironment(env);
    if (execute) this.execute = execute;
    else {
      // Startup-only process configuration. Never change the profile per request.
      for (const key of [
        'AMBIANCE_LOCAL_PROFILE',
        'USE_LOCAL_EMBEDDINGS',
        'AMBIANCE_QWEN_IDLE_MS',
        'AMBIANCE_QWEN_SEARCH',
      ])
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
          "Build context under the host agent's direction. local_explore discover ranks issue words with lexical retrieval by default; opt-in hybrid uses a ready local index and reports fallback. search remains literal. Batch queries or selected reads, and reuse returned refs to read or follow; choose each next hop from inspected source. Its maxTokens is the shared JSON evidence budget; transport allowance is automatic. Returned source counts as inspection. Verify HTTP prefixes and call wiring: candidate links are not proven execution edges. Re-search after source edits. Direct reads and normal source tools are also available; no exploration or context call is mandatory. Stop when the task is grounded and verify changes.",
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
      const args = parsed.data;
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
        if (tool.operation === 'explore') runtimeArgs.maxEncodedChars = responseBudget * 4 - 1024;
        const result = await Promise.race([
          this.execute(tool.operation, runtimeArgs, { signal: extra.signal }),
          cancelled,
        ]);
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
