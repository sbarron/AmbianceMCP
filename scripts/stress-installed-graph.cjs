// Exercise installed packages via real CLI processes and independent stdio clients.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createRequire } = require('node:module');
const resolve = createRequire(path.resolve(process.argv[2] || '.', 'package.json'));
const server = path.join(path.dirname(resolve.resolve('@jackjackstudios/ambiance-mcp')), 'cli.js');
const cli = resolve.resolve('@jackjackstudios/ambiance-cli');
const { Client } = resolve('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = resolve('@modelcontextprotocol/sdk/client/stdio.js');
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ambiance-p0-stress-'));
const root = path.join(base, 'worktree');
const env = {
  ...process.env,
  AMBIANCE_HOME: path.join(base, 'state'),
  AMBIANCE_LOCAL_PROFILE: 'default',
  AMBIANCE_SKIP_INDEXING: 'true',
  USE_LOCAL_EMBEDDINGS: 'false',
  AMBIANCE_GRAPH: 'auto',
  WORKSPACE_FOLDER: root,
  LOG_LEVEL: 'silent',
};
for (const k of ['AMBIANCE_CLI_RUNTIME_PATH', 'NODE_PATH', 'NODE_OPTIONS']) delete env[k];
const metrics = {
  clients: 4,
  files: 100,
  lookups: 0,
  staleChecks: 0,
  stops: 0,
  conflicts: 0,
  restarts: 0,
  syncs: 0,
};
const name = n => 'worker' + n;
function put(n, v) {
  fs.writeFileSync(
    path.join(root, name(n) + '.ts'),
    'export function ' + name(n) + '() { return ' + v + ' }\n'
  );
}
function callCLI(...args) {
  return JSON.parse(
    execFileSync(process.execPath, [cli, ...args, '--project-path', root, '--json'], {
      env,
      cwd: root,
      encoding: 'utf8',
      timeout: 90000,
    })
  );
}
async function start() {
  const c = new Client({ name: 'ambiance-stress', version: '1.0.0' });
  await c.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [server],
      env,
      cwd: root,
      stderr: 'pipe',
    })
  );
  return c;
}
async function request(client, args, allowError = false) {
  const r = await client.callTool({
    name: 'local_explore',
    arguments: { ...args, projectPath: root },
  });
  const out = r.structuredContent || JSON.parse(r.content[0].text);
  if (allowError && !out.success) return { error: out.error.message };
  assert.ok(!r.isError && out.success, r.content[0].text);
  return out.data;
}
async function inspect(client, n, expected, extra = {}) {
  const r = await request(client, { action: 'inspect', mode: 'auto', query: name(n), ...extra });
  assert.equal(r.metadata.graph.effectiveMode, 'graph');
  assert.ok(!r.metadata.graph.dense);
  assert.equal(r.evidence[0].file, name(n) + '.ts');
  assert.ok(r.evidence[0].content.includes('return ' + expected + ' }'));
  metrics.lookups++;
  return r;
}
async function main() {
  const clients = [];
  try {
    fs.mkdirSync(root);
    for (let n = 0; n < metrics.files; n++) put(n, n);
    const first = callCLI('graph', 'build');
    assert.equal(first.status, 'ready');
    assert.equal(first.errors, 0);
    assert.equal(callCLI('graph', 'sync').generation, first.generation);
    for (let i = 0; i < metrics.clients; i++) clients.push(await start());
    await Promise.all(
      clients.map(async (c, i) => {
        for (let j = 0; j < 5; j++) {
          const task = { harnessId: 'stress-' + i + '-' + j, harnessMode: 'fixed' };
          for (let k = 0; k < 6; k++) {
            const n = (i * 25 + j * 6 + k) % 100;
            const r = await inspect(c, n, n, task);
            assert.equal(r.harness.remaining, 5 - k);
          }
          const stopped = await request(c, { action: 'inventory', ...task });
          assert.equal(stopped.harness.exhausted, true);
          assert.equal(stopped.inventory, undefined);
          metrics.stops++;
        }
      })
    );
    // A shared task must never admit more than six successful dispatches.
    const shared = { harnessId: 'collision', action: 'inventory', maxTargets: 2 };
    const results = await Promise.all(clients.map(c => request(c, shared, true)));
    for (const r of results) {
      if (r.error) {
        assert.match(r.error, /changed|busy|conflict/i);
        metrics.conflicts++;
      } else assert.ok(r.inventory);
    }
    let admitted = clients.length - metrics.conflicts;
    for (let j = 0; j < 7; j++) {
      const r = await request(clients[0], shared);
      if (!r.inventory) {
        assert.ok(r.harness.exhausted);
        break;
      }
      admitted++;
    }
    assert.equal(admitted, 6);
    const continued = { harnessId: 'process-boundary', harnessMode: 'fixed' };
    const once = await inspect(clients[0], 84, 84, continued);
    assert.equal(once.harness.remaining, 5);
    await clients[0].close();
    clients[0] = await start();
    metrics.restarts++;
    const again = await request(clients[0], {
      ...continued,
      action: 'read',
      ref: once.targets[0].ref,
    });
    assert.equal(again.harness.remaining, 4);
    assert.equal(again.harness.omitted, 1);
    const third = callCLI(
      'explore',
      'inspect',
      '--mode',
      'auto',
      '--query',
      'worker83',
      '--harness-id',
      continued.harnessId
    );
    assert.equal(third.harness.remaining, 3);
    for (let pass = 0; pass < 3; pass++) {
      const before = await Promise.all(clients.map((c, i) => inspect(c, i, pass * 100 + i)));
      for (let n = 0; n < 10; n++) put(n, (pass + 1) * 100 + n);
      for (const [i, c] of clients.entries()) {
        const stale = await request(c, { action: 'read', ref: before[i].targets[0].ref }, true);
        if (stale.error) assert.match(stale.error, /stale|invalid|changed|refresh|rediscover/i);
        else assert.equal(stale.evidence.length, 0);
        metrics.staleChecks++;
      }
      const sync = callCLI('graph', 'sync');
      assert.equal(sync.status, 'ready');
      assert.equal(sync.errors, 0);
      assert.equal(sync.parsed, 10);
      metrics.syncs++;
      await Promise.all(clients.map((c, i) => inspect(c, i, (pass + 1) * 100 + i)));
    }
  } finally {
    await Promise.allSettled(clients.map(c => c.close()));
    // Windows may briefly retain handles to the fixture after the stdio clients exit.
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 8, retryDelay: 125 });
  }
  console.log(JSON.stringify({ ...metrics, passed: true }));
}
main().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
