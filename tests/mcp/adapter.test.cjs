const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { AmbianceMCPServer } = require('../../dist/src/index.js');
const { selectTools, resultSchema } = require('../../dist/src/mcp/tools.js');
const { successResult, errorResult } = require('../../dist/src/mcp/response.js');

async function session(execute, env = {}) {
  const server = new AmbianceMCPServer(execute, env);
  const client = new Client({ name: 'acceptance', version: '1.0.0' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, server, close: () => Promise.all([client.close(), server.close()]) };
}

function verify(result, budget = 3000) {
  assert.equal(resultSchema.safeParse(result.structuredContent).success, true);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.ok(
    Math.ceil(JSON.stringify(result).length / 4) <= budget,
    `budget exceeded: ${JSON.stringify(result).length}`
  );
}

test('default discovery is compact, includes deterministic context, and never executes the runtime', async () => {
  let calls = 0;
  const s = await session(async () => {
    calls++;
    throw Error('must stay lazy');
  });
  try {
    const { tools } = await s.client.listTools();
    assert.equal(tools.length, 9);
    assert.ok(!tools.some(t => t.name === 'local_graph'));
    assert.ok(!selectTools({ AMBIANCE_GRAPH: 'auto' }).some(t => t.name === 'local_graph'));
    for (const group of ['graph', 'all']) {
      const env = { AMBIANCE_MCP_TOOLS: group };
      assert.ok(selectTools(env).some(t => t.name === 'local_graph'));
      assert.ok(
        !selectTools({ ...env, AMBIANCE_GRAPH: 'off' }).some(t => t.name === 'local_graph')
      );
    }
    assert.ok(tools.some(t => t.name === 'manage_embeddings'));
    assert.ok(tools.some(t => t.name === 'local_context'));
    assert.ok(tools.every(t => t.outputSchema && t.inputSchema));
    const schema = tools.find(t => t.name === 'local_explore').inputSchema;
    // The input schema must permit callers to omit defaulted fields.
    assert.equal(schema.additionalProperties, false);
    assert.ok(!schema.required?.includes('maxTokens'));
    assert.ok(!schema.required?.includes('action'));
    assert.equal(schema.properties.action.default, 'search');
    assert.equal(schema.properties.maxTokens.default, 6000);
    assert.deepEqual(schema.properties.harnessMode.enum, ['fixed', 'range', 'adaptive', 'assist']);
    assert.equal(calls, 0);
  } finally {
    await s.close();
  }
});

test('legacy task runtimes keep fixed P0 and reject explicit v2 modes', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ambiance-v1-'));
  const runtime = path.join(root, 'runtime.cjs');
  fs.writeFileSync(
    runtime,
    `
    exports.runtimeApiVersion = 1;
    exports.runtimeCapabilities = { explorationHarness: 1 };
    exports.executeRuntime = async () => ({ success: true, harness: { remaining: 5 } });
  `
  );
  const env = { ...process.env };
  const s = await session(undefined, {
    AMBIANCE_CLI_RUNTIME_PATH: runtime,
    AMBIANCE_LOCAL_PROFILE: 'default',
    USE_LOCAL_EMBEDDINGS: 'false',
  });
  t.after(async () => {
    await s.close();
    for (const key of ['AMBIANCE_LOCAL_PROFILE', 'USE_LOCAL_EMBEDDINGS', 'AMBIANCE_QWEN_IDLE_MS']) {
      if (env[key] === undefined) delete process.env[key];
      else process.env[key] = env[key];
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const call = extra =>
    s.client.callTool({
      name: 'local_explore',
      arguments: {
        projectPath: root,
        action: 'search',
        query: 'apple',
        harnessId: 'task',
        ...extra,
      },
    });
  const fixed = await call({});
  assert.ok(!fixed.isError, fixed.content[0].text);
  assert.equal(fixed.structuredContent.data.harness.remaining, 5);
  for (const harnessMode of ['fixed', 'range', 'adaptive']) {
    const r = await call({ harnessMode });
    assert.ok(r.isError);
    assert.match(r.structuredContent.error.message, /harness v2/);
  }
  assert.ok((await call({ harnessMode: 'unlimited' })).isError);
  for (const harnessMode of ['explicit', 'targeted', 'guided', 'dedup', 'compact', 'focused']) {
    const invalid = await call({ harnessMode });
    assert.ok(invalid.isError);
    assert.match(invalid.content[0].text, /INVALID_ARGUMENTS/);
  }
  for (const extra of [
    { harnessMode: 'assist' },
    { action: 'inventory' },
    { action: 'prepareEdit' },
  ]) {
    const r = await call(extra);
    assert.ok(r.isError);
    assert.match(r.structuredContent.error.message, /editAssistance v1/);
  }
});

test('all seven legacy local names remain available through optional groups', () => {
  const names = selectTools({ AMBIANCE_MCP_TOOLS: 'frontend,maintenance' }).map(t => t.name);
  for (const name of [
    'local_context',
    'local_project_hints',
    'local_file_summary',
    'local_debug_context',
    'ast_grep_search',
    'frontend_insights',
    'manage_embeddings',
  ])
    assert.ok(names.includes(name));
  assert.ok(
    selectTools({ USE_LOCAL_EMBEDDINGS: 'true' }).some(t => t.name === 'manage_embeddings')
  );
  assert.ok(!selectTools({}).some(t => t.name === 'local_handoff'));
  assert.ok(selectTools({ AMBIANCE_MCP_TOOLS: 'handoff' }).some(t => t.name === 'local_handoff'));
});

test('invalid input returns a structured execution error without calling the runtime', async () => {
  let calls = 0;
  const s = await session(async () => {
    calls++;
  });
  try {
    for (const args of [
      {},
      { query: 'x', maxTokens: 'large' },
      { query: 'x', taskType: 'invalid' },
      { query: 'x', evidenceScope: 'invalid' },
      { query: 'x', unknown: true },
    ]) {
      const result = await s.client.callTool({ name: 'local_context', arguments: args });
      verify(result);
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.error.code, 'INVALID_ARGUMENTS');
    }
    const grep = await s.client.callTool({ name: 'ast_grep_search', arguments: {} });
    assert.equal(grep.isError, true);
    assert.equal(calls, 0);
  } finally {
    await s.close();
  }
});

test('handler success=false and thrown exceptions set isError=true', async () => {
  const s = await session(async (_op, args) => {
    if (args.query === 'throw') throw Error('provider unavailable');
    if (args.query === 'bare-false') return { success: false };
    if (args.query === 'reason-only') return { success: false, reason: 'index unavailable' };
    if (args.query === 'diagnostic') return { success: true, error: 'nonfatal diagnostic' };
    return { success: false, error: 'index unavailable' };
  });
  try {
    for (const query of ['false', 'bare-false', 'reason-only', 'throw']) {
      const result = await s.client.callTool({ name: 'local_context', arguments: { query } });
      verify(result);
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent.success, false);
      assert.ok(result.structuredContent.error.recovery);
    }
    const diagnostic = await s.client.callTool({
      name: 'local_context',
      arguments: { query: 'diagnostic' },
    });
    verify(diagnostic);
    assert.equal(diagnostic.structuredContent.success, true);
    assert.notEqual(diagnostic.isError, true);
  } finally {
    await s.close();
  }
});

test('disabled and prototype property tool names cannot invoke handlers', async () => {
  const s = await session(async () => {
    throw Error('must not execute');
  });
  try {
    for (const name of ['frontend_insights', 'toString', '__proto__']) {
      const result = await s.client.callTool({ name, arguments: {} });
      assert.equal(result.structuredContent.error.code, 'UNKNOWN_TOOL');
    }
  } finally {
    await s.close();
  }
});

test('response budget counts text, structured output, and escaping while preserving valid JSON', () => {
  const raw = {
    content: 'line "\\\n'.repeat(3000),
    jumpTargets: Array.from({ length: 80 }, (_, i) => ({
      file: `src/source${i}.ts`,
      symbol: 'helper',
      start: i + 1,
      end: i + 2,
      snippet: 'duplicate'.repeat(1000),
    })),
    byFile: { big: 'duplicate'.repeat(10000) },
    answerDraft: 'duplicate'.repeat(10000),
    metadata: { retrievalStrategy: 'deterministic' },
    embeddingSync: { enabled: false, checked: false },
  };
  for (const budget of [256, 1000, 3000]) {
    const result = successResult('local_context', raw, budget);
    verify(result, budget);
    assert.equal(
      result.structuredContent.truncated,
      result.structuredContent.data.locations.length < 80
    );
    assert.ok(!result.content[0].text.includes('duplicate'));
    assert.equal(result.structuredContent.data.embeddingSync.enabled, false);
    for (const location of result.structuredContent.data.locations) {
      assert.ok(location[0] >= 0 && location[0] < result.structuredContent.data.files.length);
    }
  }
  verify(errorResult('local_context', 'EXECUTION_FAILED', 'x'.repeat(10000), 256), 256);
});

test('AI report trimming preserves whole source excerpts that fit the response', () => {
  const excerpt = {
    path: 'src/example.ts',
    symbol: 'loadSettings',
    startLine: 4,
    endLine: 4,
    truncated: false,
    content: '4: export function loadSettings() { return loadDefaults(); }',
  };
  const oversized = { ...excerpt, content: 'x'.repeat(4000) };
  const raw = {
    success: true,
    output: 'Analysis. '.repeat(600),
    sourceEvidence: [oversized, excerpt],
  };
  const result = successResult('ai_get_context', raw, 500);
  verify(result, 500);
  assert.ok(result.structuredContent.truncated);
  assert.deepEqual(result.structuredContent.data.sourceEvidence, [excerpt]);
  assert.match(result.structuredContent.data.output, /Analysis/);
  assert.match(result.structuredContent.data.output, /\[truncated\]$/);
});

test('normal evidence retains exact source locations and explicit degraded status', () => {
  const result = successResult(
    'local_context',
    {
      content: 'Source evidence',
      jumpTargets: [
        {
          file: 'src/source.ts',
          symbol: 'helper',
          start: 4,
          end: 9,
          snippet: 'not needed',
        },
      ],
      embeddingSync: {
        enabled: true,
        checked: true,
        updated: false,
        degraded: true,
        errors: ['offline'],
      },
      embeddingsUsed: false,
    },
    3000
  );
  verify(result);
  assert.deepEqual(result.structuredContent.data.files, ['src/source.ts']);
  assert.deepEqual(result.structuredContent.data.locations, [[0, 'helper', 4, 9]]);
  assert.equal(result.structuredContent.data.embeddingSync.degraded, true);
  assert.equal(result.structuredContent.truncated, false);
});

test('dense index responses preserve ranked locations and file IDs at a small budget', () => {
  const root = require('node:path').resolve('frozen-project');
  const targets = Array.from({ length: 20 }, (_, i) => ({
    file: require('node:path').join(root, `src/module${i % 4}.ts`),
    symbol: `anchor${i}`,
    start: i + 1,
    end: i + 2,
  }));
  const result = successResult(
    'local_context',
    {
      content: 'duplicate navigation'.repeat(1000),
      jumpTargets: targets,
      embeddingSync: { enabled: false, checked: false, updated: false },
      metadata: { retrievalStrategy: 'deterministic', filesScanned: 200 },
    },
    1000,
    { projectPath: root, format: 'index' }
  );
  verify(result, 1000);
  assert.equal(result.structuredContent.data.locations.length, 20);
  assert.equal(result.structuredContent.truncated, false);
  for (const [i, location] of result.structuredContent.data.locations.entries()) {
    assert.equal(result.structuredContent.data.files[location[0]], `src/module${i % 4}.ts`);
    assert.equal(location[1], `anchor${i}`);
  }
});

test('forced index trimming keeps the highest-ranked prefix and valid file references', () => {
  const path = require('node:path');
  const root = path.resolve('rank-budget');
  for (const locationCount of [120, 600]) {
    const targets = Array.from({ length: locationCount }, (_, i) => ({
      file: path.join(root, `src/module${i % 6}.ts`),
      symbol: `priority_${i}`,
      start: i + 1,
      end: i + 2,
    }));
    for (const budget of [256, 400, 1000]) {
      const result = successResult('local_context', { jumpTargets: targets }, budget, {
        projectPath: root,
        format: 'index',
      });
      verify(result, budget);
      const { data, truncated } = result.structuredContent;
      assert.equal(truncated, true);
      assert.equal(data.totalLocations, targets.length);
      assert.ok(data.locations.length > 0 && data.locations.length < targets.length);
      for (const [i, row] of data.locations.entries()) {
        assert.equal(data.files[row[0]], `src/module${i % 6}.ts`);
        assert.deepEqual(row.slice(1), [`priority_${i}`, i + 1, i + 2]);
      }
    }
  }
});

test('concurrent calls preserve per-request project, task, and budget', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ambiance-concurrent-'));
  const projects = ['one', 'two'].map(name => {
    const project = path.join(root, name);
    fs.mkdirSync(project);
    return project;
  });
  const s = await session(async (operation, args) => {
    await new Promise(resolve => setTimeout(resolve, args.maxTokens === 1000 ? 15 : 1));
    return {
      operation,
      projectPath: args.projectPath,
      taskType: args.taskType,
      budget: args.maxTokens,
    };
  });
  try {
    const a = {
      query: 'helper',
      projectPath: projects[0],
      taskType: 'understand',
      maxTokens: 1000,
    };
    const b = {
      query: 'helper',
      projectPath: projects[1],
      taskType: 'test',
      maxTokens: 3000,
    };
    const results = await Promise.all(
      [a, b].map(arguments => s.client.callTool({ name: 'local_context', arguments }))
    );
    assert.equal(results[0].structuredContent.data.projectPath, a.projectPath);
    assert.equal(results[0].structuredContent.data.budget, 1000);
    assert.equal(results[1].structuredContent.data.taskType, 'test');
    assert.equal(results[1].structuredContent.data.projectPath, b.projectPath);
    assert.equal(results[1].structuredContent.data.budget, 3000);
  } finally {
    await s.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('invalid workspace paths fail before runtime dispatch for all workspace operations', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ambiance-invalid-workspace-'));
  const file = path.join(root, 'file.txt');
  fs.writeFileSync(file, 'not a directory');
  let calls = 0;
  const s = await session(async () => {
    calls++;
    return { success: true };
  });
  try {
    for (const projectPath of [path.join(root, 'missing'), file]) {
      for (const [name, args] of [
        ['local_context', { query: 'anchor' }],
        ['local_explore', { action: 'search', query: 'anchor' }],
        ['local_runtime_status', {}],
      ]) {
        const result = await s.client.callTool({ name, arguments: { ...args, projectPath } });
        verify(result, name === 'local_explore' ? 25024 : 3000);
        assert.equal(result.isError, true);
        assert.equal(result.structuredContent.error.code, 'PROJECT_PATH_INVALID');
        assert.ok(result.structuredContent.error.message.includes(projectPath));
        assert.match(result.structuredContent.error.recovery, /existing directory/);
      }
    }
    assert.equal(calls, 0);
  } finally {
    await s.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('enhanced response budgeting retains complete attributed source blocks instead of dropping the bundle', () => {
  const blocks = Array.from(
    { length: 20 },
    (_, i) =>
      `### source${i} (src/module${i}.ts:10-35)\n\n\`\`\`typescript\n` +
      Array.from({ length: 24 }, (_, n) => `const line${n} = "source ${i} quote \\\" and λ";`).join(
        '\n'
      ) +
      '\n```\nExcerpt; read the full implementation.'
  );
  const raw = {
    content: '## Source evidence\n\n' + blocks.join('\n\n'),
    jumpTargets: blocks.map((_, i) => ({
      file: `src/module${i}.ts`,
      symbol: `source${i}`,
      start: 10,
      end: 35,
    })),
    embeddingSync: { enabled: true, checked: true, updated: false, errors: [] },
    embeddingsUsed: true,
  };
  let previous = 0;
  for (const budget of [3000, 6000, 12000]) {
    const result = successResult('local_context', raw, budget, { format: 'enhanced' });
    verify(result, budget);
    const { data } = result.structuredContent;
    assert.equal(data.locations.length, 20);
    const kept = data.content.split('\n\n').filter(block => block.startsWith('### source')).length;
    assert.ok(kept > previous, `expected evidence growth at ${budget}: ${kept} <= ${previous}`);
    previous = kept;
    for (const match of data.content.matchAll(/### source(\d+) /g))
      assert.ok(data.content.includes(blocks[Number(match[1])]));
    assert.equal((data.content.match(/^```/gm) || []).length, kept * 2);
    assert.equal(result.structuredContent.truncated, true);
    assert.equal(data.embeddingSync.checked, true);
  }
});

test('an enhanced source bundle is preserved exactly when its response envelope fits', () => {
  const content =
    '## Source evidence\n\n### entry (src/entry.ts:1-3)\n\n```typescript\nexport const value = "λ";\n```';
  const result = successResult(
    'local_context',
    {
      content,
      jumpTargets: [{ file: 'src/entry.ts', symbol: 'entry', start: 1, end: 3 }],
    },
    32000,
    { format: 'enhanced' }
  );
  verify(result, 32000);
  assert.equal(result.structuredContent.data.content, content);
  assert.equal(result.structuredContent.truncated, false);
});

test('curated context budget and whole response budget are independent per request', async () => {
  const seen = [];
  const s = await session(async (_operation, args) => {
    seen.push(args);
    return { contextBudget: args.maxTokens, query: args.query };
  });
  try {
    const requests = [
      { query: 'six', format: 'enhanced', contextTokens: 6000, maxTokens: 16000 },
      { query: 'twelve', format: 'enhanced', contextTokens: 12000, maxTokens: 32000 },
    ];
    const results = await Promise.all(
      requests.map(arguments => s.client.callTool({ name: 'local_context', arguments }))
    );
    for (const [i, result] of results.entries()) {
      verify(result, requests[i].maxTokens);
      assert.equal(result.structuredContent.data.contextBudget, requests[i].contextTokens);
      assert.equal(seen.find(args => args.query === requests[i].query).contextTokens, undefined);
    }
  } finally {
    await s.close();
  }
});

test('discovery forwards implementation scope and rejects clients or runtimes that ignore it', async () => {
  const calls = [];
  const s = await session(async (operation, args) => {
    assert.equal(operation, 'explore');
    calls.push(args);
    return {
      kind: 'exploration',
      targets: [],
      metadata: args.query === 'legacy' ? {} : { evidenceScope: args.evidenceScope },
    };
  });
  try {
    const discover = { action: 'discover', query: 'map update', evidenceScope: 'implementation' };
    const call = args => s.client.callTool({ name: 'local_explore', arguments: args });
    const success = await call(discover);
    assert.equal(success.structuredContent.success, true);
    assert.equal(calls[0].evidenceScope, 'implementation');
    assert.equal(calls[0].excludePatterns, undefined);
    const legacy = await call({ ...discover, query: 'legacy' });
    assert.equal(legacy.isError, true);
    assert.match(legacy.structuredContent.error.message, /did not apply implementation scope/);
    for (const args of [
      { ...discover, action: 'search' },
      { ...discover, evidenceScope: 'invalid' },
    ]) {
      const invalid = await call(args);
      assert.equal(invalid.structuredContent.error.code, 'INVALID_ARGUMENTS');
    }
    assert.equal(calls.length, 2);
  } finally {
    await s.close();
  }
});

test('structured evidence and definition lookups use the existing exploration transport', async () => {
  const calls = [];
  const s = await session(async (operation, args) => {
    assert.equal(operation, 'explore');
    calls.push(args);
    return {
      success: true,
      metadata: { evidenceScope: args.evidenceScope },
      evidence: [
        {
          ref: 'e1.test',
          content: 'first',
          context: [{ line: 1, kind: 'period', text: 'FY 2026' }],
        },
      ],
    };
  });
  const call = args => s.client.callTool({ name: 'local_explore', arguments: args });
  try {
    const { tools } = await s.client.listTools();
    const props = tools.find(t => t.name === 'local_explore').inputSchema.properties;
    assert.ok(props.action.enum.includes('evidence'));
    assert.ok(props.relation.enum.includes('definition'));
    const args = {
      action: 'evidence',
      query: 'q'.repeat(347),
      scope: 'src',
      reranker: 'ettin',
      evidenceScope: 'implementation',
      maxTokens: 500,
    };
    const packet = await call(args);
    verify(packet, 3024);
    assert.equal(packet.structuredContent.data.evidence[0].context[0].text, 'FY 2026');
    assert.equal(calls[0].reranker, 'ettin');
    assert.equal(calls[0].scope, 'src');
    assert.equal(calls[0].evidenceScope, 'implementation');
    assert.equal(calls[0].maxTokens, 500);
    assert.equal(calls[0].useEmbeddings, undefined);
    const relation = { action: 'follow', relation: 'definition', ref: 'e1.test', query: 'LIMIT' };
    await call(relation);
    assert.equal(calls[1].relation, 'definition');
    for (const invalid of [
      { ...args, mode: 'hybrid' },
      { ...args, reranker: 'other' },
      { ...args, query: 'x'.repeat(1201) },
      { ...args, python: 'untrusted' },
      { ...args, modelPath: 'untrusted' },
      { action: 'discover', query: 'x'.repeat(301) },
      { action: 'read', ref: 'x', reranker: 'bm25' },
      { action: 'evidence' },
      { ...relation, query: undefined },
    ]) {
      const result = await call(invalid);
      assert.equal(result.structuredContent.error.code, 'INVALID_ARGUMENTS');
    }
    assert.equal(calls.length, 2);
  } finally {
    await s.close();
  }
});

test('implementation scope adds runtime path exclusions only for that lookup', async () => {
  const received = [];
  const s = await session(async (operation, args) => {
    assert.equal(operation, 'context');
    received.push(args);
    return { content: 'source' };
  });
  try {
    const inputs = [
      { query: 'implementation', evidenceScope: 'implementation', excludePatterns: ['vendor/**'] },
      { query: 'all', evidenceScope: 'all', excludePatterns: ['vendor/**'] },
      { query: 'default' },
    ];
    for (const args of inputs) {
      const result = await s.client.callTool({ name: 'local_context', arguments: args });
      verify(result);
      assert.equal(result.structuredContent.success, true);
    }
    assert.equal(received[0].query, 'implementation');
    assert.equal(received[0].excludePatterns[0], 'vendor/**');
    for (const pattern of ['tests/**', '**/__tests__/**', '*.d.ts', '**/*.d.ts', '**/*.md'])
      assert.ok(received[0].excludePatterns.includes(pattern));
    assert.deepEqual(received[1].excludePatterns, ['vendor/**']);
    assert.equal(received[2].excludePatterns, undefined);
    assert.ok(received.every(args => !Object.hasOwn(args, 'evidenceScope')));
  } finally {
    await s.close();
  }
});

test('cancellation reaches the runtime and later requests remain usable', async () => {
  let started;
  const ready = new Promise(resolve => {
    started = resolve;
  });
  let cancelled = false;
  const s = await session(async (_operation, args, options) => {
    if (args.query !== 'wait') return { content: 'still usable' };
    return new Promise(resolve => {
      options.signal.addEventListener(
        'abort',
        () => {
          cancelled = true;
          resolve({ content: 'completed after cancellation' });
        },
        { once: true }
      );
      started();
    });
  });
  try {
    const controller = new AbortController();
    const pending = s.client.callTool(
      { name: 'local_context', arguments: { query: 'wait' } },
      undefined,
      { signal: controller.signal }
    );
    const rejection = assert.rejects(pending);
    await ready;
    controller.abort();
    await rejection;
    const after = await s.client.callTool({ name: 'local_context', arguments: { query: 'next' } });
    assert.equal(after.structuredContent.success, true);
    assert.equal(cancelled, true);
  } finally {
    await s.close();
  }
});

test('optional tools validate and forward their provider contracts without startup calls', async () => {
  const calls = [];
  const s = await session(
    async (operation, args) => {
      calls.push({ operation, args });
      return { operation };
    },
    { AMBIANCE_MCP_TOOLS: 'all' }
  );
  try {
    assert.equal(calls.length, 0);
    for (const [name, operation, args] of [
      ['frontend_insights', 'frontend', { subtree: 'app' }],
      ['manage_embeddings', 'embeddings', { action: 'update', files: ['src/new.ts'] }],
      ['local_handoff', 'handoff', { action: 'evidence', identifier: 'handoff-id', tests: true }],
      [
        'ai_get_context',
        'ai_context',
        { taskType: 'refactor', modelPreference: 'mini', complexity: 'comprehensive' },
      ],
      [
        'ai_code_explanation',
        'ai_explanation',
        { code: 'return 1', audience: 'beginner', includeImprovement: false },
      ],
      ['ai_project_insights', 'ai_insights', { analysisType: 'security', focusAreas: ['testing'] }],
      ['ai_debug', 'ai_debug', { debugContext: { errors: [], matches: [] }, maxSuggestions: 3 }],
      [
        'ambiance_search_github_repos',
        'cloud_search',
        { query: 'helper', github_repo: 'owner/repo' },
      ],
      ['ambiance_list_github_repos', 'cloud_list', {}],
      [
        'ambiance_get_context',
        'cloud_unified',
        { query: 'helper', github_repo: 'owner/repo', hints: ['src'], token_budget: 2000 },
      ],
      [
        'ambiance_get_graph_context',
        'cloud_graph',
        { query: 'helper', github_repos: ['owner/repo'], max_nodes: 10 },
      ],
    ]) {
      const result = await s.client.callTool({ name, arguments: args });
      verify(result);
      assert.equal(result.structuredContent.success, true, JSON.stringify(result));
      assert.equal(calls.at(-1).operation, operation);
      for (const key of Object.keys(args)) assert.deepEqual(calls.at(-1).args[key], args[key]);
    }
  } finally {
    await s.close();
  }
});

test('explore forwards discovery and selected read batches and enforces field bounds', async () => {
  const calls = [];
  const s = await session(async (op, args) => {
    calls.push({ op, args });
    return { success: true, results: [{ query: 'cancel upload', targets: [{ ref: 'one' }] }] };
  });
  try {
    const discovery = await s.client.callTool({
      name: 'local_explore',
      arguments: {
        action: 'discover',
        queries: ['cancel upload', 'retry handler'],
        mode: 'hybrid',
      },
    });
    assert.equal(discovery.structuredContent.success, true);
    assert.deepEqual(calls[0].args.queries, ['cancel upload', 'retry handler']);
    assert.equal(calls[0].args.mode, 'hybrid');
    assert.equal(discovery.structuredContent.data.results[0].targets[0].ref, 'one');
    await s.client.callTool({
      name: 'local_explore',
      arguments: {
        action: 'read',
        selections: [{ ref: 'one' }, { filePath: 'src/a.ts', symbol: 'f' }],
      },
    });
    assert.deepEqual(calls[1].args.selections, [
      { ref: 'one' },
      { filePath: 'src/a.ts', symbol: 'f' },
    ]);
    await s.client.callTool({
      name: 'local_explore',
      arguments: { action: 'follow', ref: 'one', relation: 'dependencies' },
    });
    assert.equal(calls[2].args.ref, 'one');
    for (const args of [
      { action: 'discover', queries: [] },
      { action: 'discover', queries: Array(11).fill('word') },
      { action: 'discover', query: 'word', mode: 'semantic' },
      { action: 'read', ref: 'a'.repeat(161) },
      { action: 'read', selections: [{ ref: 'one', unexpected: true }] },
    ]) {
      const result = await s.client.callTool({ name: 'local_explore', arguments: args });
      assert.equal(result.structuredContent.error.code, 'INVALID_ARGUMENTS');
    }
    assert.equal(calls.length, 3);
  } finally {
    await s.close();
  }
});
