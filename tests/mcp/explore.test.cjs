const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { AmbianceMCPServer } = require('../../dist/src/index.js');
const { executeRuntime } = require('@jackjackstudios/ambiance-cli/runtime');

test('real exploration handles framing automatically and never truncates source', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ambiance-explore-mcp-'));
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ambiance-explore-mcp-state-'));
  const before = process.env.AMBIANCE_HOME;
  process.env.AMBIANCE_HOME = home;
  const source = `export function launch() {\n${Array.from({ length: 150 }, (_, i) => `  const value${i} = '\\\\quoted\\\\';`).join('\n')}\n  return 'last-branch';\n}\n`;
  fs.writeFileSync(path.join(root, 'source.ts'), source);
  const server = new AmbianceMCPServer(executeRuntime, {});
  const client = new Client({ name: 'explore-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  try {
    const tools = await client.listTools();
    const schema = tools.tools.find(t => t.name === 'local_explore').inputSchema;
    assert.ok(schema.properties.action.enum.includes('alternative'));
    assert.equal(
      tools.tools.find(t => t.name === 'local_explore').annotations.idempotentHint,
      false
    );
    const args = {
      action: 'read',
      projectPath: root,
      filePath: 'source.ts',
      symbol: 'launch',
    };
    const small = await client.callTool({
      name: 'local_explore',
      arguments: { ...args, maxTokens: 256 },
    });
    assert.equal(small.structuredContent.success, true);
    assert.deepEqual(small.structuredContent.data.evidence, []);
    assert.equal(small.structuredContent.data.deferred.length, 1);
    assert.equal(small.structuredContent.truncated, false);
    assert.ok(JSON.stringify(small.structuredContent.data).length <= 256 * 4);
    const large = await client.callTool({
      name: 'local_explore',
      arguments: { ...args, maxTokens: 6000 },
    });
    assert.equal(large.structuredContent.data.evidence[0].content, source.trimEnd());
    assert.equal(large.structuredContent.data.evidence[0].completeSymbol, true);
    assert.equal(large.structuredContent.truncated, false);
    assert.ok(JSON.stringify(large.structuredContent.data).length <= 6000 * 4);
    const sessionId = large.structuredContent.data.sessionId;
    const follow = await client.callTool({
      name: 'local_explore',
      arguments: { action: 'search', projectPath: root, sessionId, query: 'last-branch' },
    });
    assert.equal(follow.structuredContent.data.targets.length, 0);
    assert.equal(follow.structuredContent.data.known.length, 1);
    assert.deepEqual(follow.structuredContent.data.evidence, []);
  } finally {
    await Promise.all([client.close(), server.close()]);
    if (before === undefined) delete process.env.AMBIANCE_HOME;
    else process.env.AMBIANCE_HOME = before;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
  }
});
