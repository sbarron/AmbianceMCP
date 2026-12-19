const test = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { AmbianceMCPServer } = require('../../dist/src/index.js');

test('context and discovery pass the original query and mode to the CLI exactly once', async () => {
  const calls = [];
  const server = new AmbianceMCPServer(async (op, args) => {
    calls.push([op, args.query, args.queryMode]);
    return { success: true };
  }, {});
  const client = new Client({ name: 'symbols', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const query = 'Where is parseBody defined?';
    const expected = [];
    for (const op of ['context', 'explore']) {
      const name = 'local_' + op;
      const args = {
        projectPath: process.cwd(),
        query,
        ...(op === 'explore' ? { action: 'discover' } : {}),
      };
      for (const queryMode of ['auto', 'verbatim']) {
        await client.callTool({ name, arguments: { ...args, queryMode } });
        expected.push([op, query, queryMode]);
      }
      const bad = await client.callTool({ name, arguments: { ...args, queryMode: 'invented' } });
      assert.equal(bad.structuredContent.error.code, 'INVALID_ARGUMENTS');
    }
    assert.deepEqual(calls, expected);
    const inspect = {
      projectPath: process.cwd(),
      action: 'inspect',
      query,
      maxLines: 4,
      maxTargets: 2,
      maxTokens: 1000,
    };
    const valid = await client.callTool({ name: 'local_explore', arguments: inspect });
    assert.ok(!valid.isError);
    assert.equal(calls.length, expected.length + 1);
    const badLines = await client.callTool({
      name: 'local_explore',
      arguments: { ...inspect, maxLines: 31 },
    });
    assert.equal(badLines.structuredContent.error.code, 'INVALID_ARGUMENTS');
    assert.equal(calls.length, expected.length + 1);
  } finally {
    await Promise.all([client.close(), server.close()]);
  }
});
