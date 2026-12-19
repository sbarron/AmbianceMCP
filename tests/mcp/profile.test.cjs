const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { resolveMcpEnvironment } = require('../../dist/src/mcp/profile.js');
const { AmbianceMCPServer } = require('../../dist/src/index.js');

test('MCP defaults to Qwen, embeddings enabled and five-minute idle residency without mutating input', () => {
  const input = {};
  assert.deepEqual(resolveMcpEnvironment(input), {
    AMBIANCE_LOCAL_PROFILE: 'qwen3',
    USE_LOCAL_EMBEDDINGS: 'true',
    AMBIANCE_QWEN_IDLE_MS: '300000',
    AMBIANCE_QWEN_SEARCH: 'vector',
  });
  assert.deepEqual(input, {});
  for (const choice of ['bounded', 'vector', 'legacy']) {
    const env = resolveMcpEnvironment({ AMBIANCE_QWEN_SEARCH: choice });
    assert.equal(env.AMBIANCE_QWEN_SEARCH, choice);
  }
});
test('explicit lightweight mode and disabled embeddings are retained', () => {
  assert.deepEqual(resolveMcpEnvironment({ AMBIANCE_LOCAL_PROFILE: 'default' }), {
    AMBIANCE_LOCAL_PROFILE: 'default',
    USE_LOCAL_EMBEDDINGS: 'true',
  });
  assert.deepEqual(resolveMcpEnvironment({ USE_LOCAL_EMBEDDINGS: 'false' }), {
    AMBIANCE_LOCAL_PROFILE: 'default',
    USE_LOCAL_EMBEDDINGS: 'false',
  });
  const selected = resolveMcpEnvironment({
    AMBIANCE_LOCAL_PROFILE: 'qwen3',
    USE_LOCAL_EMBEDDINGS: 'false',
    AMBIANCE_QWEN_IDLE_MS: '0',
  });
  assert.equal(selected.USE_LOCAL_EMBEDDINGS, 'false');
  assert.equal(selected.AMBIANCE_QWEN_IDLE_MS, '0');
  assert.throws(
    () => resolveMcpEnvironment({ AMBIANCE_LOCAL_PROFILE: 'unknown' }),
    /Unknown local profile/
  );
});
test('constructing and closing the adapter never loads the runtime', async () => {
  const before = { ...process.env };
  try {
    const server = new AmbianceMCPServer(undefined, {
      AMBIANCE_CLI_RUNTIME_PATH: 'missing-runtime-must-stay-lazy.js',
    });
    assert.equal(process.env.AMBIANCE_LOCAL_PROFILE, 'qwen3');
    await server.initializeAsync();
    await server.close();
  } finally {
    process.env = before;
  }
});

test('an older runtime gives an explicit Qwen error and still supports explicit lightweight mode', async () => {
  const before = { ...process.env };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'ambiance-mcp-compat-'));
  const runtimePath = path.join(folder, 'runtime.cjs');
  fs.writeFileSync(
    runtimePath,
    'exports.runtimeApiVersion = 1; exports.executeRuntime = async () => ({ content: "lightweight runtime" });'
  );
  try {
    for (const profile of ['qwen3', 'default']) {
      const server = new AmbianceMCPServer(undefined, {
        AMBIANCE_LOCAL_PROFILE: profile,
        AMBIANCE_CLI_RUNTIME_PATH: runtimePath,
      });
      const client = new Client({ name: 'compatibility', version: '1' });
      const [a, b] = InMemoryTransport.createLinkedPair();
      try {
        await Promise.all([server.connect(a), client.connect(b)]);
        const result = await client.callTool({
          name: 'local_context',
          arguments: { projectPath: folder, query: 'example' },
        });
        if (profile === 'qwen3') {
          assert.equal(result.isError, true);
          assert.match(result.structuredContent.error.message, /does not support qwen3/);
        } else {
          assert.notEqual(result.isError, true);
          assert.equal(result.structuredContent.data.content, 'lightweight runtime');
        }
      } finally {
        await Promise.all([client.close(), server.close()]);
      }
    }
  } finally {
    process.env = before;
    fs.unlinkSync(runtimePath);
    fs.rmdirSync(folder);
  }
});
