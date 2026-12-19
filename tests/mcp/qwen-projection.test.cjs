const test = require('node:test');
const assert = require('node:assert/strict');
const { projectResult, successResult } = require('../../dist/src/mcp/response.js');

const bundle = () => ({
  success: true,
  version: 2,
  embeddingsUsed: true,
  content:
    'Query: held parcel\n\nFILE src/dispatch.ts:2-3\n2: if (!allowed) return "held";\n3: return "sent";',
  jumpTargets: [{ file: 'src/dispatch.ts', symbol: 'dispatchParcel', startLine: 2, endLine: 3 }],
  metadata: {
    localProfile: 'qwen3',
    searchBackend: 'vector',
    model: 'Qwen/Qwen3-Embedding-0.6B',
    dimensions: 512,
    quantization: 'turbo4',
    retrievalStrategy: 'qwen-contextual-bm25-rrf',
    budget: { tokenizer: 'o200k_base', scope: 'whole-json', usedTokens: 700, maxTokens: 1600 },
  },
});
test('Qwen coordinates and profile are preserved without mislabelling the runtime budget as a wire budget', () => {
  const projected = projectResult(bundle(), { format: 'enhanced' });
  assert.deepEqual(projected.locations, [[0, 'dispatchParcel', 2, 3]]);
  assert.equal(projected.metadata.localProfile, 'qwen3');
  assert.equal(projected.metadata.searchBackend, 'vector');
  assert.equal(projected.metadata.runtimeBudget.scope, 'cli-runtime-json-before-mcp-projection');
  assert.equal(projected.metadata.runtimeBudget.usedTokens, 700);
  assert.equal(projected.metadata.budget, undefined);
  assert.match(projected.content, /2: if/);
});
test('numbered Qwen source blocks survive budget trimming as complete blocks', () => {
  const raw = bundle();
  raw.content += '\n\nFILE src/large.ts:1-1\n1: ' + 'largeEvidence'.repeat(400);
  raw.jumpTargets.push({ file: 'src/large.ts', symbol: 'large', startLine: 1, endLine: 1 });
  const result = successResult('local_context', raw, 1000, { format: 'enhanced' });
  assert.equal(result.structuredContent.success, true);
  assert.equal(result.structuredContent.truncated, true);
  assert.match(result.structuredContent.data.content, /FILE src\/dispatch.ts:2-3/);
  assert.doesNotMatch(result.structuredContent.data.content, /largeEvidence/);
  assert.ok(Math.ceil(JSON.stringify(result).length / 4) <= 1000);
});
