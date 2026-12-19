import { z } from 'zod';
import { zodToJsonSchema } from 'zod-to-json-schema';
import type { RuntimeOperation } from '@jackjackstudios/ambiance-cli/runtime';

const optionalText = z.string().min(1).optional();
const bool = z.boolean().optional();
const count = (max = 10000) => z.number().int().min(1).max(max).optional();
const formats = (...values: [string, ...string[]]) => z.enum(values).optional();
const common = {
  projectPath: optionalText.describe(
    'Absolute path of the task repository or worktree. Reuse it on follow-ups. If omitted, a single client workspace root is used. Clients without roots support fall back to WORKSPACE_FOLDER or the server working directory.'
  ),
  maxTokens: z
    .number()
    .int()
    .min(256)
    .max(16000)
    .default(3000)
    .describe('Estimated token budget for the entire MCP result, including both representations.'),
};
const exclusions = z.array(z.string()).optional();
const context = {
  query: z.string().trim().min(1),
  queryMode: z
    .enum(['auto', 'verbatim'])
    .optional()
    .describe(
      'Auto focuses explicit symbol lookups and preserves contextual questions. Verbatim disables symbol preparation.'
    ),
  maxTokens: z
    .number()
    .int()
    .min(256)
    .max(64000)
    .default(3000)
    .describe(
      'Estimated budget for the complete MCP response, including both representations; independent of contextTokens for source evidence.'
    ),
  contextTokens: z
    .number()
    .int()
    .min(256)
    .max(16000)
    .optional()
    .describe(
      'Budget for curated source evidence from the shared CLI runtime, independent of maxTokens for the whole MCP response. For enhanced bundles, use contextTokens=6000 with maxTokens=16000, or contextTokens=12000 with maxTokens=32000. Index format remains pointers only.'
    ),
  taskType: formats('understand', 'debug', 'trace', 'spec', 'test'),
  evidenceScope: formats('all', 'implementation').describe(
    'Use implementation to exclude conventional tests, fixtures, docs, examples, benchmarks and TypeScript declarations when locating code to edit. Omit for all source and supporting files.'
  ),
  format: formats('index', 'enhanced', 'xml', 'structured', 'compact', 'system-map'),
  useEmbeddings: bool.describe(
    'False selects deterministic retrieval without embedding setup. True enables semantic retrieval and may block on cold index creation or freshness repair; omitted follows runtime configuration.'
  ),
  disableEmbeddings: bool,
  autoSync: bool,
  autoSyncBatchSize: count(1000),
  maxSimilarChunks: count(50),
  generateEmbeddingsIfMissing: bool.describe(
    'False skips creating a missing semantic index; existing indexes may still receive freshness repairs. Use useEmbeddings=false to avoid embedding work entirely.'
  ),
  useProjectHintsCache: bool,
  astQueries: z.array(z.record(z.unknown())).optional(),
  attackPlan: formats('auto', 'init-read-write', 'api-route', 'error-driven', 'auth'),
  folderPath: optionalText,
  excludePatterns: exclusions,
  embeddingSimilarityThreshold: z.number().min(0).max(1).optional(),
};

export const resultSchema = z
  .object({
    success: z.boolean(),
    tool: z.string(),
    data: z.record(z.unknown()).optional(),
    error: z.object({ code: z.string(), message: z.string(), recovery: z.string() }).optional(),
    truncated: z.boolean(),
    estimatedTokens: z.number().int().nonnegative(),
  })
  .strict();

export const navigationSchema = z
  .object({
    projectPath: z.string().optional(),
    files: z.array(z.string()),
    locations: z.array(
      z.tuple([
        z.number().int().nonnegative(),
        z.string(),
        z.number().int().positive().nullable(),
        z.number().int().positive().nullable(),
      ])
    ),
    totalLocations: z
      .number()
      .int()
      .nonnegative()
      .describe(
        'Original location count before MCP budget trimming; retained locations are a ranked prefix.'
      ),
  })
  .passthrough();
const contextResultSchema = resultSchema.extend({
  data: z.union([navigationSchema, z.object({ content: z.string() }).passthrough()]).optional(),
});

export interface AdapterTool {
  name: string;
  description: string;
  operation: RuntimeOperation;
  group: string;
  schema: z.AnyZodObject;
  readOnly: boolean;
}

function tool(
  name: string,
  operation: RuntimeOperation,
  description: string,
  shape: z.ZodRawShape,
  group = 'core',
  readOnly = true
): AdapterTool {
  return {
    name,
    operation,
    description,
    group,
    readOnly,
    schema: z.object({ ...common, ...shape }).strict(),
  };
}

export const adapterTools: AdapterTool[] = [
  tool(
    'local_explore',
    'explore',
    'Explore under your direction. inspect takes one query and returns ranked source directly in evidence (default top 1, up to 12 lines each, maxTargets 1-5 and maxLines 1-30). Use its ref with read for the full target. discover ranks issue words across source, identifiers and paths (lexical by default; mode=hybrid uses a ready local semantic index and reports fallback). search retains literal matching. Use query or queries for discovery; results contain ranked targets with match reasons and reusable refs. read accepts ref, selected targetIds, a file/symbol/range, or selections for a batch; follow accepts ref or sessionId and targetIds. Example: discover {query:"cancel upload retry"}; select the retry handler rather than a UI label, then read {ref:"<returned ref>"}. If its source calls abortUpload, discover {query:"abortUpload"} and read both relevant adapters with selections:[{ref:"<first ref>"},{ref:"<second ref>"}], checking which the caller imports. A literal search for "cancel upload retry" may return no matches; retry the same words with discover. A known entry point found by native search can be read directly with filePath and symbol. Choose next hops from evidence and stop when grounded, including after one or zero calls. Static links are candidates, not proven execution edges. Re-search after edits. maxTokens bounds the shared JSON evidence payload; transport allowance is automatic. Do not pass contextTokens or useEmbeddings.',
    {
      action: z
        .enum(['search', 'discover', 'inspect', 'alternative', 'read', 'follow', 'status'])
        .default('search'),
      maxLines: count(30).describe(
        'Inspect defaults to 12 lines. If you abstain and hasAlternative is true, use action=alternative with the original ref once (1-6 lines, maxTokens capped at 650).'
      ),
      queryMode: z
        .enum(['auto', 'verbatim'])
        .optional()
        .describe(
          'Discover and inspect. Auto focuses explicit symbol lookups. Literal search and reads are unchanged.'
        ),
      scope: optionalText.describe(
        'Optional relative file/directory restriction for search or lexical references; narrow it after finding the relevant subsystem.'
      ),
      sessionId: optionalText,
      query: z.string().trim().min(1).max(300).optional(),
      queries: z.array(z.string().trim().min(1).max(300)).min(1).max(10).optional(),
      mode: z.enum(['lexical', 'hybrid']).optional(),
      ref: z.string().min(1).max(160).optional(),
      selections: z
        .array(
          z
            .object({
              ref: z.string().min(1).max(160).optional(),
              targetIds: z.array(z.string().min(1)).max(10).optional(),
              filePath: optionalText,
              symbol: optionalText,
              startLine: count(1000000),
              endLine: count(1000000),
            })
            .strict()
        )
        .min(1)
        .max(10)
        .optional(),
      filePath: optionalText,
      symbol: optionalText,
      startLine: count(1000000),
      endLine: count(1000000),
      targetIds: z.array(z.string().min(1)).max(10).optional(),
      relation: z.enum(['dependencies', 'references', 'routes']).optional(),
      maxTargets: count(50),
      maxTokens: z
        .number()
        .int()
        .min(256)
        .max(16000)
        .default(6000)
        .describe(
          'Budget for the shared JSON evidence payload, identical to CLI explore --max-tokens. MCP framing allowance is automatic; no separate contextTokens parameter.'
        ),
    }
  ),
  tool(
    'local_context',
    'context',
    'Conceptual/vocabulary discovery using the configured local profile, Qwen/BM25 by default in this adapter. For a repair, use evidenceScope=implementation when looking for code to edit. If an excerpt misses the relevant branch, call local_explore with action=read and the relative file and line range, or action=discover with a focused query. Request format=enhanced for curated source evidence. contextTokens=6000 or 12000 controls source evidence; allow maxTokens=16000 or 32000 respectively for the complete response. A cold semantic request may create or refresh an index and load the local encoder. useEmbeddings=false explicitly selects deterministic retrieval without that work. If retrieval fails, continue normal source search. Decode locations as [fileIndex, symbol, startLine, endLine], with files[fileIndex] relative to projectPath. Reports freshness and degradation.',
    context
  ),
  tool(
    'local_project_hints',
    'hints',
    'Orient within a project: architecture, modules, and entry points.',
    {
      format: formats('compact', 'structured', 'json', 'markdown', 'html'),
      maxFiles: count(),
      folderPath: optionalText,
      includeContent: bool,
      useAI: bool,
      query: optionalText,
      maxFileSizeForSymbols: count(1000000),
      showmetadata: bool,
    }
  ),
  tool(
    'local_file_summary',
    'summary',
    'Inspect a source file and its symbols. Relative files resolve against projectPath.',
    {
      filePath: z.string().min(1),
      includeSymbols: bool,
      maxSymbols: count(1000),
      format: formats('xml', 'structured', 'compact'),
    }
  ),
  tool('local_debug_context', 'debug', 'Find source evidence for errors and stack traces.', {
    logText: z.string().min(1),
    maxMatches: count(100),
    useEmbeddings: bool,
    format: formats('structured', 'compact', 'detailed'),
    embeddingSimilarityThreshold: z.number().min(0).max(1).optional(),
    contextLines: count(100),
    maxFiles: count(),
    maxSimilarChunks: count(50),
    generateEmbeddingsIfMissing: bool,
  }),
  tool(
    'ast_grep_search',
    'grep',
    'Search AST structure. filePattern is a literal file or directory, not a glob; pattern is code, not regex.',
    {
      pattern: optionalText,
      rulePath: optionalText,
      ruleYaml: optionalText,
      ruleJson: z.record(z.unknown()).optional(),
      language: optionalText,
      filePattern: optionalText,
      maxMatches: count(1000),
      includeContext: bool,
      contextLines: z.number().int().min(0).max(50).optional(),
      excludePatterns: exclusions,
      format: formats('structured', 'compact', 'json'),
    }
  ),
  tool(
    'local_project_manifest',
    'manifest',
    'List project files and symbols with source line references.',
    {
      filePattern: optionalText,
      exportsOnly: bool,
      includeTypes: bool,
      includeClasses: bool,
      includeInterfaces: bool,
      maxFiles: count(),
      includeLines: bool,
      groupByFolder: bool,
      sortBy: formats('name', 'line'),
      format: formats('compact', 'tree', 'json', 'flat'),
      language: optionalText,
      excludePatterns: exclusions,
    }
  ),
  tool(
    'local_runtime_status',
    'doctor',
    'Inspect CLI runtime and optional dependency readiness on demand.',
    {}
  ),
  tool(
    'frontend_insights',
    'frontend',
    'Inspect frontend routes, components, data flow, and risks.',
    {
      format: formats('structured', 'json', 'compact', 'markdown'),
      includeContent: bool,
      subtree: optionalText,
      maxFiles: count(),
      useEmbeddings: bool,
      analyzePatterns: bool,
      generateEmbeddingsIfMissing: bool,
      maxSimilarComponents: count(20),
      embeddingSimilarityThreshold: z.number().min(0).max(1).optional(),
    },
    'frontend'
  ),
  tool(
    'manage_embeddings',
    'embeddings',
    'Maintain the CLI index, including incremental update and repair. Mutating actions are explicit.',
    {
      action: formats(
        'status',
        'health_check',
        'create',
        'update',
        'validate',
        'list_projects',
        'delete_project',
        'project_details',
        'recent_files',
        'file_chunks',
        'check_stale',
        'find_duplicates',
        'cleanup_duplicates',
        'get_workspace',
        'set_workspace',
        'validate_workspace'
      ),
      projectIdentifier: optionalText,
      format: formats('structured', 'compact', 'detailed'),
      force: bool,
      autoFix: bool,
      maxFixTime: count(3600000),
      batchSize: count(1000),
      includeStats: bool,
      checkIntegrity: bool,
      confirmDeletion: bool,
      maxFiles: count(),
      excludePatterns: exclusions,
      allowHiddenFolders: bool,
      autoGenerate: bool,
      files: z.array(z.string()).optional(),
      limit: count(1000),
      filePath: optionalText,
      autoUpdate: bool,
      quantization: formats('turbo4', 'turbo2', 'int8', 'float32'),
    },
    'maintenance',
    false
  ),
  tool(
    'local_handoff',
    'handoff',
    'Find or create compact Codex/Claude handoffs scoped to this project. Transcript export requires includeTranscript=true.',
    {
      action: formats('list', 'search', 'create', 'show', 'evidence'),
      sources: z.array(z.enum(['codex', 'claude'])).optional(),
      allProjects: bool,
      limit: count(1000),
      includeCurrent: bool,
      query: optionalText,
      selection: count(10000),
      sessionId: optionalText,
      listId: optionalText,
      compact: bool,
      handoffsDir: optionalText,
      includeTranscript: bool,
      identifier: optionalText,
      evidenceId: optionalText,
      kind: optionalText,
      tests: bool,
      turns: optionalText,
    },
    'handoff',
    false
  ),
  tool(
    'ai_get_context',
    'ai_context',
    'Ask the configured AI adviser a project question. Returns ranked numbered source in sourceEvidence alongside the adviser report. useEmbeddings=false selects deterministic retrieval; true adds semantic candidates when configured. Inspect the excerpts for citations. If a needed branch is missing, use local_explore to refine the query and read the implementation.',
    {
      query: optionalText,
      taskType: formats('debug', 'implement', 'understand', 'refactor', 'test', 'document'),
      includeExplanations: bool,
      focusFiles: z.array(z.string()).optional(),
      complexity: formats('simple', 'detailed', 'comprehensive'),
      format: formats('xml', 'markdown', 'structured', 'json'),
      modelPreference: formats('mini', 'base', 'auto'),
      maxSimilarChunks: count(50),
      generateEmbeddingsIfMissing: bool,
      embeddingSimilarityThreshold: z.number().min(0).max(1).optional(),
      excludePatterns: exclusions,
      useEmbeddings: bool,
    },
    'ai',
    false
  ),
  tool(
    'ai_code_explanation',
    'ai_explanation',
    'Explain code using the configured AI provider.',
    {
      filePath: optionalText,
      code: optionalText,
      query: optionalText,
      audience: formats('beginner', 'intermediate', 'expert'),
      includeImprovement: bool,
      language: optionalText,
      focus: optionalText,
    },
    'ai',
    false
  ),
  tool(
    'ai_project_insights',
    'ai_insights',
    'Generate AI project insights.',
    {
      analysisType: formats('architecture', 'quality', 'security', 'performance', 'comprehensive'),
      includeRecommendations: bool,
      focusAreas: z.array(z.string()).optional(),
      outputFormat: formats('structured', 'markdown', 'executive-summary'),
      excludePatterns: exclusions,
    },
    'ai',
    false
  ),
  tool(
    'ai_debug',
    'ai_debug',
    'Analyze errors using the configured AI provider.',
    {
      debugContext: z
        .object({ errors: z.array(z.unknown()), matches: z.array(z.unknown()) })
        .passthrough(),
      analysisType: formats('comprehensive', 'quick_fix', 'root_cause', 'prevention'),
      includeCodeExamples: bool,
      maxSuggestions: count(10),
    },
    'ai',
    false
  ),
  tool(
    'ambiance_search_github_repos',
    'cloud_search',
    'Search an indexed GitHub repository through Ambiance.',
    {
      query: z.string().min(1),
      github_repo: z.string().min(1),
      branch: optionalText,
      k: count(100),
    },
    'cloud',
    false
  ),
  tool(
    'ambiance_list_github_repos',
    'cloud_list',
    'List repositories available through Ambiance.',
    {},
    'cloud',
    false
  ),
  tool(
    'ambiance_get_context',
    'cloud_unified',
    'Retrieve context from an indexed GitHub repository.',
    {
      query: z.string().min(1),
      github_repo: z.string().min(1),
      branch: optionalText,
      hints: z.array(z.string()).optional(),
      token_budget: count(16000),
    },
    'cloud',
    false
  ),
  tool(
    'ambiance_get_graph_context',
    'cloud_graph',
    'Retrieve graph context across indexed GitHub repositories.',
    {
      query: z.string().min(1),
      github_repo: optionalText,
      github_repos: z.array(z.string().min(1)).optional(),
      branch: optionalText,
      max_nodes: count(1000),
      max_tokens: count(16000),
      include_related_files: bool,
      focus_areas: z.array(z.string()).optional(),
    },
    'cloud',
    false
  ),
];

export function selectTools(env: NodeJS.ProcessEnv = process.env): AdapterTool[] {
  const groups = new Set(
    (env.AMBIANCE_MCP_TOOLS || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
  );
  // Existing embedding-enabled configurations retain their maintenance tool.
  if (env.USE_LOCAL_EMBEDDINGS === 'true' || env.USE_LOCAL_STORAGE === 'true')
    groups.add('maintenance');
  return adapterTools.filter(t => t.group === 'core' || groups.has(t.group) || groups.has('all'));
}

export function describeTool(t: AdapterTool) {
  return {
    name: t.name,
    description: t.description,
    inputSchema: zodToJsonSchema(t.schema as z.ZodTypeAny, { $refStrategy: 'none' }),
    outputSchema: zodToJsonSchema(
      (t.operation === 'context' ? contextResultSchema : resultSchema) as z.ZodTypeAny,
      {
        $refStrategy: 'none',
      }
    ),
    annotations: {
      readOnlyHint: t.readOnly,
      destructiveHint: !t.readOnly,
      idempotentHint: t.readOnly && t.operation !== 'explore',
      openWorldHint: ['ai', 'cloud'].includes(t.group),
    },
  };
}
