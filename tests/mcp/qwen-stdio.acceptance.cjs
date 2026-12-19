// Opt-in, requires cached Qwen assets. Run after building MCP and its CLI dependency.
// Only the final chat response is a fixture. Retrieval and JSON-RPC use the real hosts.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');
const { once } = require('node:events');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

test('Qwen through stdio preserves filtered, current evidence and reports the actual backend', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ambiance-qwen-'));
  const projectPath = path.join(root, 'fixture');
  const storage = path.join(root, 'index');
  const messages = [];
  const adviser = http.createServer(async (request, response) => {
    let body = '';
    for await (const part of request) body += part;
    messages.push(JSON.parse(body).messages);
    response.setHeader('Content-Type', 'application/json');
    response.end(
      JSON.stringify({
        id: 'local',
        object: 'chat.completion',
        created: 1,
        model: 'gpt-4o-mini',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'Source received.' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    );
  });
  t.after(async () => {
    adviser.close();
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });
  adviser.listen(0, '127.0.0.1');
  await once(adviser, 'listening');
  fs.mkdirSync(path.join(projectPath, 'src'), { recursive: true });
  fs.writeFileSync(path.join(projectPath, 'package.json'), '{"name":"fixture"}');
  fs.writeFileSync(
    path.join(projectPath, 'src', 'other.ts'),
    "export function dispatchParcelOther() { return 'excluded'; }\n"
  );
  const write = state =>
    fs.writeFileSync(
      path.join(projectPath, 'src', 'dispatch.ts'),
      "export function dispatchParcel(parcel: { held: boolean }) {\n  if (parcel.held) return '" +
        state +
        "';\n  return 'accepted';\n}\n"
    );
  const query = 'dispatchParcel';
  const backend = process.env.AMBIANCE_QWEN_SEARCH || 'legacy';
  const client = new Client({ name: 'qwen-stdio', version: '1' });
  const env = {
    ...process.env,
    WORKSPACE_FOLDER: projectPath,
    AMBIANCE_HOME: path.join(root, 'home'),
    LOCAL_STORAGE_PATH: storage,
    LOG_LEVEL: 'silent',
    USE_LOCAL_EMBEDDINGS: 'true',
    AMBIANCE_MCP_TOOLS: 'ai',
    AMBIANCE_LOCAL_PROFILE: 'qwen3',
    AMBIANCE_QWEN_DEVICE: process.env.AMBIANCE_QWEN_DEVICE || 'cpu',
    OPENAI_PROVIDER: 'openai',
    OPENAI_BASE_URL: 'http://127.0.0.1:' + adviser.address().port + '/v1',
    OPENAI_API_KEY: 'local-only',
    OPENAI_BASE_MODEL: 'gpt-4o-mini',
    OPENAI_MINI_MODEL: 'gpt-4o-mini',
  };
  const entry = path.resolve(
    process.env.AMBIANCE_MCP_ENTRY || path.join(__dirname, '../../dist/src/cli.js')
  );
  const call = async (name, args) => {
    const reply = await client.callTool(
      { name, arguments: { projectPath, query, maxTokens: 8000, ...args } },
      undefined,
      { timeout: 150000 }
    );
    assert.equal(reply.structuredContent?.success, true, JSON.stringify(reply.content));
    assert.deepEqual(reply.structuredContent, JSON.parse(reply.content[0].text));
    assert.ok(JSON.stringify(reply).length <= 32000);
    return reply.structuredContent.data;
  };
  try {
    write('manual-review');
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [entry], cwd: __dirname, env })
    );
    assert.ok((await client.listTools()).tools.some(tool => tool.name === 'ai_get_context'));
    assert.match(
      JSON.stringify(await call('local_explore', { action: 'search' })),
      /dispatchParcel/
    );
    assert.equal(fs.existsSync(storage), false);
    const file = path.join(projectPath, 'src', 'dispatch.ts');
    const initialSize = fs.statSync(file).size;
    const timestamp = new Date('2025-03-10T12:34:56Z');
    let previous;
    // Reuse one query throughout. The second change is invisible to mtime and size checks.
    for (const state of ['manual-review', 'manual-checks', 'hold-for-approval']) {
      write(state);
      fs.utimesSync(file, timestamp, timestamp);
      assert.equal(fs.statSync(file).mtimeMs, timestamp.getTime());
      if (state === 'manual-checks') assert.equal(fs.statSync(file).size, initialSize);
      const current = await call('local_context', {
        format: 'enhanced',
        contextTokens: 2000,
        useEmbeddings: true,
        excludePatterns: ['src/other.ts'],
      });
      assert.equal(current.metadata.searchBackend, backend);
      assert.equal(current.metadata.staleCandidatesSkipped, 0);
      assert.ok(current.content.includes(state));
      if (previous) assert.ok(!current.content.includes(previous));
      assert.ok(!current.files.includes('src/other.ts'));
      const ask = () =>
        call('ai_get_context', {
          useEmbeddings: true,
          focusFiles: ['src/dispatch.ts'],
          generateEmbeddingsIfMissing: false,
          embeddingSimilarityThreshold: 0.05,
        });
      const advice = await ask();
      assert.equal(advice.metadata.embeddingsUsed, true);
      assert.equal(advice.metadata.searchBackend, backend);
      assert.ok(advice.sourceEvidence.length > 0);
      assert.ok(advice.sourceEvidence.every(e => e.path === 'src/dispatch.ts'));
      assert.ok(JSON.stringify(advice.sourceEvidence).includes(state));
      assert.ok(JSON.stringify(messages.at(-1)).includes(state));
      assert.deepEqual((await ask()).sourceEvidence, advice.sourceEvidence);
      if (previous) assert.ok(!JSON.stringify(advice.sourceEvidence).includes(previous));
      previous = state;
    }
  } finally {
    await client.close();
  }
});
