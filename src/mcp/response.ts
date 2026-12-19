import { navigationSchema, resultSchema } from './tools';
import * as path from 'path';

export interface ProjectionOptions {
  projectPath?: string;
  format?: string;
}

export function projectResult(raw: any, options: ProjectionOptions = {}): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null) return { content: String(raw ?? '') };
  if (raw.jumpTargets) {
    const files: string[] = [];
    const locations = raw.jumpTargets.map((t: any) => {
      const file = (
        options.projectPath && path.isAbsolute(t.file)
          ? path.relative(options.projectPath, t.file)
          : t.file
      ).replace(/\\/g, '/');
      let index = files.indexOf(file);
      if (index < 0) {
        index = files.length;
        files.push(file);
      }
      return [
        index,
        t.symbol,
        t.start ?? t.startLine ?? null,
        t.end ?? t.endLine ?? t.start ?? t.startLine ?? null,
      ];
    });
    return navigationSchema.parse({
      ...(options.projectPath ? { projectPath: options.projectPath } : {}),
      // Index text repeats these locations. Keep each ranked location exactly once.
      ...((options.format || 'index') !== 'index'
        ? { content: raw.content || raw.compactedContent }
        : {}),
      files,
      locations,
      totalLocations: locations.length,
      metadata: {
        ...Object.fromEntries(
          [
            'filesScanned',
            'symbolsConsidered',
            'retrievalStrategy',
            'searchBackend',
            'semanticCandidates',
            'moduleCoverage',
            'localProfile',
            'model',
            'dimensions',
            'quantization',
            'totalChunks',
            'currentSourceCandidates',
            'staleCandidatesSkipped',
            'deferredLocations',
          ]
            .filter(key => raw.metadata?.[key] !== undefined)
            .map(key => [key, raw.metadata[key]])
        ),
        ...(raw.metadata?.budget
          ? {
              runtimeBudget: {
                ...raw.metadata.budget,
                scope: 'cli-runtime-json-before-mcp-projection',
              },
            }
          : {}),
      },
      embeddingSync: raw.embeddingSync,
      embeddingsUsed: raw.embeddingsUsed,
    });
  }
  const { compactedContent, byFile, answerDraft, formattedOutput, ...rest } = raw;
  return rest;
}

export function errorResult(tool: string, code: string, message: string, maxTokens = 3000) {
  return fitResponse(
    {
      success: false,
      tool: tool.slice(0, 100),
      error: {
        code,
        message: message.slice(0, 1200),
        recovery:
          code === 'PROJECT_PATH_REQUIRED' || code === 'PROJECT_PATH_INVALID'
            ? 'Retry the same call with projectPath set to an existing directory for the task repository or worktree, using its absolute path on follow-ups.'
            : code === 'INVALID_ARGUMENTS'
              ? 'Check the tool input schema and retry.'
              : code === 'CANCELLED'
                ? 'Work already started may finish; check status before retrying a mutation.'
                : tool === 'local_explore'
                  ? 'Check projectPath and target/session IDs. Re-search after source edits; retry a busy session after its pending call finishes. Increase the response budget if necessary.'
                  : 'Check projectPath and local_runtime_status; retry with useEmbeddings=false for deterministic context.',
      },
      truncated: false,
      estimatedTokens: 0,
    },
    maxTokens
  );
}

export function successResult(
  tool: string,
  raw: any,
  maxTokens: number,
  options: ProjectionOptions = {}
) {
  if (raw?.success === false || (raw?.error && raw?.success !== true)) {
    const message = typeof raw.error === 'string' ? raw.error : JSON.stringify(raw.error || raw);
    return errorResult(tool, 'EXECUTION_FAILED', message, maxTokens);
  }
  return fitResponse(
    {
      success: true,
      tool,
      data: projectResult(raw, options),
      truncated: false,
      estimatedTokens: 0,
    },
    maxTokens
  );
}

function wrap(result: any) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(result) }],
    structuredContent: result,
    ...(result.success ? {} : { isError: true }),
  };
}

/** Measure the complete serialized result, including JSON escaping and duplicated structured output.
 * This is a character estimate (4 chars/token), not a model tokenizer guarantee.
 */
function fitResponse(initial: any, maxTokens: number) {
  const result = JSON.parse(JSON.stringify(initial));
  const budget = Math.max(256, Math.min(64000, maxTokens));
  while (true) {
    result.estimatedTokens = Math.ceil(JSON.stringify(wrap(result)).length / 4);
    const measured = Math.ceil(JSON.stringify(wrap(result)).length / 4);
    result.estimatedTokens = measured;
    if (Math.ceil(JSON.stringify(wrap(result)).length / 4) <= budget) {
      resultSchema.parse(result);
      return wrap(result);
    }
    result.truncated = true;
    if (
      Array.isArray(result.data?.sourceEvidence) &&
      result.data.sourceEvidence.length &&
      typeof result.data.output === 'string'
    ) {
      // Keep complete, citable excerpts when a long adviser report exceeds the wire budget.
      const data = result.data;
      const { sourceEvidence, output } = data;
      const marker = '\n[truncated]';
      const fits = () => JSON.stringify(wrap(result)).length <= budget * 4;
      data.output = marker;
      data.sourceEvidence = [];
      for (const excerpt of sourceEvidence) {
        data.sourceEvidence.push(excerpt);
        if (!fits()) data.sourceEvidence.pop();
      }
      data.output = output;
      if (data.sourceEvidence.length) {
        let end = output.length;
        while (!fits() && end > 0) {
          end = Math.floor(end / 2);
          data.output = output.slice(0, end) + marker;
        }
      }
      continue;
    }
    // Navigation has priority over presentation. File IDs must remain stable: never shorten
    // the file dictionary or truncate its paths while a location can still reference them.
    if (Array.isArray(result.data?.locations)) {
      const data = result.data;
      if (data.content) {
        const blocks = sourceBlocks(data.content);
        delete data.content;
        // Keep ranked, attributable source excerpts that fit alongside navigation.
        // Never slice a function or discard the entire bundle just because its
        // original renderer used a larger share of the response budget.
        const kept: string[] = [];
        for (const block of blocks) {
          data.content = [...kept, block].join('\n\n');
          if (Math.ceil(JSON.stringify(wrap(result)).length / 4) <= budget) kept.push(block);
        }
        if (kept.length) data.content = kept.join('\n\n');
        else delete data.content;
        continue;
      }
      if (data.locations.length > 0) {
        data.locations.pop();
        data.files.length = data.locations.reduce(
          (max: number, row: any[]) => Math.max(max, row[0] + 1),
          0
        );
        continue;
      }
      data.files = [];
      if (data.metadata) {
        delete data.metadata;
        continue;
      }
      if (data.projectPath) {
        delete data.projectPath;
        continue;
      }
    }
    if (!shrinkLargest(result.data || result.error)) {
      const before = JSON.stringify(result);
      if (result.data)
        result.data = { message: 'Result exceeds budget. Narrow the query or increase maxTokens.' };
      else result.error.message = result.error.message.slice(0, 100);
      if (JSON.stringify(result) === before)
        throw new Error('Unable to fit MCP result within response budget');
    }
  }
}

/** Source headings and fences are emitted by the shared runtime formatter. */
function sourceBlocks(content: string): string[] {
  const blocks: string[] = [];
  let current: string[] | undefined;
  let fence: string | undefined;
  let hasSource = false;
  let numberedFile = false;
  const finish = () => {
    if (current && hasSource && !fence) blocks.push(current.join('\n').trim());
    current = undefined;
    hasSource = false;
    numberedFile = false;
  };
  for (const line of content.split('\n')) {
    if (!fence && /^FILE .+:\d+-\d+$/.test(line)) {
      finish();
      current = [line];
      numberedFile = true;
      continue;
    }
    if (numberedFile) {
      if (/^\d+: /.test(line)) {
        current!.push(line);
        hasSource = true;
      } else if (!line.trim()) current!.push(line);
      else finish();
      continue;
    }
    if (!fence && /^### .+\(.+:\d+(?:-\d+)?\)\s*$/.test(line)) {
      finish();
      current = [line];
      continue;
    }
    if (!fence && /^## /.test(line)) finish();
    if (!current) continue;
    current.push(line);
    const marker = line.match(/^(`{3,}|~{3,})(.*)$/);
    if (!marker) continue;
    if (!fence) {
      fence = marker[1];
      hasSource = true;
    } else if (marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) {
      fence = undefined;
    }
  }
  finish();
  return blocks;
}

function shrinkLargest(data: any): boolean {
  if (!data || typeof data !== 'object') return false;
  let best: { parent: any; key: string; size: number } | undefined;
  const visit = (value: any) => {
    for (const key of Object.keys(value)) {
      const item = value[key];
      if (
        (typeof item === 'string' && item.length > 120) ||
        (Array.isArray(item) && item.length > 0)
      ) {
        const size = JSON.stringify(item).length;
        if (!best || size > best.size) best = { parent: value, key, size };
      } else if (item && typeof item === 'object') visit(item);
    }
  };
  visit(data);
  if (!best) return false;
  const { parent, key } = best;
  const item = parent[key];
  parent[key] = Array.isArray(item)
    ? item.slice(0, Math.floor(item.length / 2))
    : item.slice(0, Math.floor(item.length / 2)) + '\n[truncated]';
  return true;
}
