const test = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

test('MCP and CLI share a model-free graph across processes', async t => {
  const runtime =
    process.env.AMBIANCE_CLI_RUNTIME_PATH ||
    require.resolve('@jackjackstudios/ambiance-cli/runtime');
  assert.ok(
    require(runtime).runtimeCapabilities?.localCodeGraph,
    'Expected a graph-capable runtime'
  );
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'graph-mcp-'));
  const root = path.join(base, 'project');
  fs.mkdirSync(root);
  fs.writeFileSync(
    path.join(root, 'price.ts'),
    'export function price(){return 10}\nexport function cart(){return price()}'
  );
  fs.writeFileSync(path.join(root, 'shipment.ts'), 'export function shipItems(){return 12}');
  fs.writeFileSync(path.join(root, 'queue.ts'), 'export function processQueue(){return 7}');
  const windowsText = 'export function windowsTotal() {\r\n  return 18;\r\n}';
  fs.writeFileSync(path.join(root, 'windows.ts'), windowsText);
  fs.writeFileSync(path.join(root, 'mixed.ts'), 'const foo = 1;\r\nconst bar = 2;\n');
  const guard = path.join(base, 'guard.cjs');
  fs.writeFileSync(
    guard,
    `
 const Module=require('node:module');
 const load=Module._load;
 Module._load=function(name,...rest){
  if(/ambiance-vector|qwenEmbeddingProvider|localEmbeddingProvider|@huggingface|@xenova|onnxruntime/i.test(name)){
   require('node:fs').writeFileSync(process.env.GRAPH_GUARD_FILE,name);
   throw Error('Unexpected embedding import '+name);
  }
  return load.call(this,name,...rest);
 };
 const cp=require('node:child_process');
 for(const key of ['spawn','spawnSync','execFile','execFileSync']){
  const orig=cp[key];
  cp[key]=function(cmd,...args){
   if(/python|qwen|ollama/i.test(cmd)){
    require('node:fs').writeFileSync(process.env.GRAPH_GUARD_FILE,cmd);
    throw Error('Unexpected model process');
   }
   return orig.call(this,cmd,...args);
  };
 }
 require('node:net').Socket.prototype.connect=function(){ throw Error('Unexpected network connection') };
 `
  );
  const env = {
    ...process.env,
    AMBIANCE_GRAPH: 'explicit',
    AMBIANCE_CLI_RUNTIME_PATH: runtime,
    AMBIANCE_HOME: path.join(base, 'home'),
    WORKSPACE_FOLDER: root,
    AMBIANCE_SKIP_INDEXING: 'true',
    AMBIANCE_LOCAL_PROFILE: 'qwen3',
    USE_LOCAL_EMBEDDINGS: 'true',
    GRAPH_GUARD_FILE: path.join(base, 'unexpected'),
  };
  const cli = path.join(path.dirname(runtime), '../cli.js');
  const client = new Client({ name: 'graph-test', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--require', guard, path.resolve(__dirname, '../../dist/src/cli.js')],
    env,
    cwd: __dirname,
    stderr: 'pipe',
  });
  const call = args =>
    client.callTool({
      name: 'local_explore',
      arguments: { projectPath: root, maxTokens: 2000, ...args },
    });
  const result = async args => {
    const r = await call(args);
    assert.ok(!r.isError, r.content[0].text);
    assert.deepEqual(JSON.parse(r.content[0].text), r.structuredContent);
    return r.structuredContent.data;
  };
  try {
    execFileSync(
      process.execPath,
      ['--require', guard, cli, 'graph', 'build', '--project-path', root, '--json'],
      { env, cwd: root }
    );
    await client.connect(transport);
    const win = await result({
      action: 'inspect',
      mode: 'graph',
      query: 'windowsTotal',
      harnessId: 'crlf',
      harnessMode: 'fixed',
    });
    assert.equal(win.evidence[0].content, windowsText);
    assert.equal(win.evidence[0].lineEnding, 'CRLF');
    assert.match(win.harness.guidance, /CRLF/);
    assert.equal(
      (await result({ action: 'read', ref: win.evidence[0].ref })).evidence[0].content,
      windowsText
    );
    const mixed = await result({ action: 'read', filePath: 'mixed.ts' });
    assert.equal(mixed.evidence[0].lineEnding, 'mixed');
    assert.equal(mixed.evidence[0].content, 'const foo = 1;\r\nconst bar = 2;\n');
    const previewWindows = await result({
      action: 'prepareEdit',
      edits: [{ filePath: 'windows.ts', old: '  return 18;\n}', new: '  return 42;\n}' }],
    });
    assert.equal(previewWindows.edits[0].old, '  return 18;\r\n}');
    assert.equal(previewWindows.edits[0].new, '  return 42;\r\n}');
    assert.equal(fs.readFileSync(path.join(root, 'windows.ts'), 'utf8'), windowsText);
    if (require(runtime).runtimeCapabilities?.editAssistance === 1) {
      const mode = { harnessId: 'paired-edit', harnessMode: 'assist' };
      const first = await result({ ...mode, action: 'search', query: 'price' });
      assert.equal(first.harness.remaining, 5);
      assert.ok(first.inventory.files.includes('price.ts'));
      assert.ok(first.evidence.some(e => e.editAnchor?.old.includes('function price')));
      const inventory = await result({
        ...mode,
        action: 'inventory',
        evidenceScope: 'implementation',
        maxTargets: 1,
      });
      assert.equal(inventory.inventory.nextOffset, 1);
      const page = await result({
        ...mode,
        action: 'inventory',
        evidenceScope: 'implementation',
        offset: 1,
        maxTargets: 1,
      });
      assert.notEqual(page.inventory.files[0], inventory.inventory.files[0]);
      const edits = [
        { filePath: 'price.ts', old: 'return 10', new: 'return 11' },
        {
          filePath: 'shipment.ts',
          startLine: 1,
          endLine: 1,
          new: 'export function shipItems(){return 13}',
        },
      ];
      const preview = await result({ ...mode, action: 'prepareEdit', edits });
      assert.equal(preview.ready, true);
      assert.equal(preview.edits.length, 2);
      assert.equal(preview.edits[1].old, 'export function shipItems(){return 12}');
      assert.match(fs.readFileSync(path.join(root, 'price.ts'), 'utf8'), /return 10/);
      assert.ok(
        (
          await call({
            action: 'prepareEdit',
            edits: [{ ...edits[0], expectedHash: '0'.repeat(64) }],
          })
        ).isError
      );
      assert.ok(
        (await call({ action: 'prepareEdit', edits: [{ ...edits[0], filePath: '../price.ts' }] }))
          .isError
      );
      assert.ok((await call({ action: 'prepareEdit', edits: [edits[0], edits[0]] })).isError);
    }
    if (require(runtime).runtimeCapabilities?.explorationHarness) {
      const task = { harnessId: 'cart-repair' };
      const batch = await result({
        ...task,
        action: 'search',
        queries: ['shipItems', 'processQueue'],
      });
      assert.equal(batch.harness.remaining, 5);
      assert.equal(batch.harness.batchedReads, 2);
      assert.equal(batch.evidence.length, 2);
      const repeat = await result({ ...task, action: 'read', ref: batch.targets[0].ref });
      assert.deepEqual(repeat.evidence, []);
      assert.equal(repeat.harness.omitted, 1);
      assert.ok(
        (await call({ ...task, query: 'x', queries: ['other'], action: 'search' })).isError
      );
      assert.ok(
        (await call({ ...task, action: 'read', filePath: 'price.ts', startLine: 3, endLine: 1 }))
          .isError
      );
      const fresh = await result({ ...task, action: 'read', filePath: 'price.ts' });
      assert.equal(fresh.harness.remaining, 3);
      if (require(runtime).runtimeCapabilities.explorationHarness >= 2) {
        const read = { action: 'read', filePath: 'price.ts', startLine: 1, endLine: 90 };
        assert.ok((await call({ ...read, harnessMode: 'range' })).isError);
        const range = await result({ ...read, harnessId: 'bounds', harnessMode: 'range' });
        assert.equal(range.rangeRecoveries[0].actualEnd, 2);
        assert.equal(range.evidence[0].end, 2);
        assert.ok((await call({ ...read, harnessId: 'bounds', harnessMode: 'adaptive' })).isError);
        const args = [
          'explore',
          'read',
          '--project-path',
          root,
          '--json',
          '--file-path',
          'price.ts',
          '--start-line',
          '1',
          '--end-line',
          '90',
          '--harness-id',
          'cross',
          '--harness-mode',
          'adaptive',
        ];
        const initial = JSON.parse(
          execFileSync(process.execPath, [cli, ...args], { env, cwd: root })
        );
        assert.equal(initial.harness.mode, 'adaptive');
        const follow = { ...read, harnessId: 'cross' };
        for (let n = 0; n < 3; n++) assert.equal((await result(follow)).harness.omitted, 1);
        const miss = await result({ action: 'search', query: 'notPresent', harnessId: 'cross' });
        assert.equal(miss.harness.recovery, true);
        assert.equal(miss.harness.remaining, 2);
        assert.equal((await result(follow)).harness.remaining, 1);
        assert.equal((await result(follow)).harness.exhausted, true);
      }
    }
    const status = await result({ action: 'graphStatus' });
    assert.equal(status.metadata.graph.status, 'ready');
    const pair = await result({
      action: 'discover',
      mode: 'graph',
      query: 'Locate shipItems and processQueue',
      graphBackend: 'index',
      maxTargets: 2,
    });
    assert.deepEqual(
      pair.targets.map(t => t.file),
      ['shipment.ts', 'queue.ts']
    );
    assert.equal(pair.metadata.graph.route, 'declaration');
    assert.equal(pair.metadata.graph.dense, false);
    const prose = { action: 'discover', mode: 'graph', query: 'shipping a cart' };
    assert.equal((await result(prose)).metadata.graph.route, 'source');
    assert.ok((await call({ ...prose, graphBackend: 'index', mode: 'lexical' })).isError);
    assert.ok((await call({ ...prose, graphBackend: 'vector2' })).isError);
    const routed = await result({
      action: 'discover',
      mode: 'auto',
      query: 'Find shipItems',
      evidenceScope: 'implementation',
    });
    assert.equal(routed.metadata.graph.route, 'declaration');
    assert.match(routed.targets[0].ref, /^e2\./);
    const deps = await result({ action: 'graph', relation: 'dependencies', symbol: 'cart' });
    assert.equal(deps.targets[1].symbol, 'price');
    const item = await result({ action: 'inspect', mode: 'graph', query: 'price' });
    const ref = item.targets[0].ref;
    assert.match(item.evidence[0].content, /return 10/);
    assert.equal(
      (await result({ action: 'graph', relation: 'callers', ref })).targets[1].symbol,
      'cart'
    );
    assert.equal((await result({ action: 'read', ref })).evidence[0].file, 'price.ts');
    assert.ok((await call({ action: 'graph', relation: 'path', ref })).isError);
    assert.ok((await call({ action: 'graph', relation: 'impact', ref, symbol: 'cart' })).isError);
    fs.writeFileSync(path.join(root, 'price.ts'), 'export function price(){return 99}');
    const stale = await result({ action: 'inspect', mode: 'graph', query: 'price' });
    assert.equal(stale.metadata.graph.status, 'stale');
    assert.deepEqual(stale.evidence, []);
  } finally {
    await client.close();
    const loaded = fs.existsSync(env.GRAPH_GUARD_FILE)
      ? fs.readFileSync(env.GRAPH_GUARD_FILE, 'utf8')
      : '';
    await fs.promises.rm(base, { recursive: true, force: true, maxRetries: 6 });
    assert.equal(loaded, '');
  }
});
