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
  const python = require(runtime).runtimeCapabilities.localCodeGraph.languages?.includes('python');
  const languages = require(runtime).runtimeCapabilities.localCodeGraph.languages || [];
  const cases = [
    [
      'csharp',
      'Conditional.cs',
      'class Cost {\n#if LEGACY\nstatic T Get<T>(T v)\n#else\nstatic T Get<T>([Marker] T v)\n#endif\n{ return v; }\nint Total() => Get<int>(3);\n}',
      'Cost.Get',
      'Cost.Total',
    ],
    [
      'go',
      'calc.go',
      'package cart\nfunc GoFee() int {return 1}\nfunc GoCost() int {return GoFee()}',
      'GoFee',
      'GoCost',
    ],
    [
      'rust',
      'lib.rs',
      'fn rust_fee() -> i32 {1}\nfn rust_cost()->i32{rust_fee()}',
      'rust_fee',
      'rust_cost',
    ],
    [
      'csharp',
      'Calc.cs',
      'class Calc {\nint Fee()=>1;\nint Cost()=>Fee();\n}',
      'Calc.Fee',
      'Calc.Cost',
    ],
    [
      'cpp',
      'calc.cpp',
      'namespace cart {\nint fee(){return 1;}\nint cost(){return fee();}\n}',
      'cart.fee',
      'cart.cost',
    ],
    [
      'c',
      'calc.c',
      'int c_fee(void){return 1;}\nint c_cost(void){return c_fee();}',
      'c_fee',
      'c_cost',
    ],
  ];
  for (const [language, file, text] of cases)
    if (languages.includes(language)) fs.writeFileSync(path.join(root, file), text);
  if (python) {
    fs.writeFileSync(
      path.join(root, 'config.py'),
      'opts = configure(\r\n    size=1,\r\n    scale=2,\r\n)\r\n'
    );
    fs.writeFileSync(path.join(root, 'billing.py'), 'def order_total(n):\r\n    return n * 2\r\n');
    fs.writeFileSync(
      path.join(root, 'models.py'),
      'class Bill:\r\n    def unit_cost(self): return 10\r\n    def total(self): return self.unit_cost()\r\nclass Item:\r\n    def unit_cost(self): return 1\r\n'
    );
    fs.writeFileSync(
      path.join(root, 'orders.py'),
      'from billing import order_total as calc\ndef checkout(): return calc(3)\n'
    );
  }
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
    AMBIANCE_MCP_TOOLS: 'graph',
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
    const graphStatus = await result({ action: 'graphStatus' });
    for (const [language, file, , symbol, caller] of cases) {
      if (!languages.includes(language)) continue;
      assert.ok(graphStatus.metadata.graph.languages.includes(language));
      const hits = await result({ action: 'graph', relation: 'callers', symbol, filePath: file });
      assert.deepEqual(
        hits.targets.map(t => t.symbol),
        [symbol, caller]
      );
      assert.equal(hits.metadata.graph.callSites, 1);
      const named = await result({
        action: 'read',
        filePath: file,
        symbol,
        harnessId: 'compiled-' + language,
        harnessMode: 'fixed',
      });
      assert.equal(named.evidence[0].symbol, symbol);
      assert.equal(named.evidence[0].hash, undefined);
      if (file === 'Conditional.cs') {
        const initial = await result({
          action: 'inspect',
          mode: 'graph',
          query: symbol,
          harnessId: 'first-discovery',
          harnessMode: 'fixed',
        });
        assert.ok(initial.related.some(h => h.kind === 'caller' && h.line === 8));
        const checked = await result({
          action: 'prepareEdit',
          edits: [
            { filePath: 'Conditional.cs', old: 'Get<T>(T v)', new: 'Get<T>(T v,int other)' },
            {
              filePath: 'Conditional.cs',
              old: 'Get<T>([Marker] T v)',
              new: 'Get<T>([Marker] T v,int other)',
            },
          ],
        });
        assert.equal(checked.checks[0].kind, 'signature');
        const audit = await result({
          action: 'checkEdits',
          harnessId: 'compiled-csharp',
          harnessMode: 'fixed',
        });
        assert.ok(audit.postEdit.tracked >= 1);
        assert.equal(audit.postEdit.changed, 0);
        assert.equal(audit.harness.remaining, 5);
        assert.match(named.evidence[0].content, /#if LEGACY[\s\S]*#else[\s\S]*#endif/);
        assert.equal(named.evidence[0].localCallers[0].line, 8);
      }
      assert.equal(named.evidence[0].localCallers[0].symbol, caller);
      const reverse = await result({
        action: 'read',
        filePath: file,
        symbol: caller,
        harnessId: 'compiled-reverse-' + language,
        harnessMode: 'fixed',
      });
      assert.ok(
        reverse.evidence[0].editContext.some(
          h => h.kind === 'callDefinition' && h.symbol === symbol
        )
      );
    }
    if (python) {
      assert.ok(graphStatus.metadata.graph.languages.includes('python'));
      const batch = await result({
        action: 'read',
        harnessMode: 'fixed',
        harnessId: 'python-batch',
        selections: [
          { filePath: 'models.py', symbol: 'Bill.unit_cost' },
          { filePath: 'models.py', symbol: 'unit_cost' },
          { filePath: 'models.py', startLine: 4, endLine: 50 },
        ],
      });
      assert.deepEqual(
        batch.results.map(r => r.outcome),
        ['delivered', 'error', 'delivered']
      );
      assert.equal(batch.evidence[0].content, '    def unit_cost(self): return 10');
      assert.deepEqual(batch.evidence[0].localCallers, [{ symbol: 'Bill.total', line: 3 }]);
      assert.deepEqual(batch.evidence[0].callerContext, {
        start: 3,
        end: 3,
        content: '    def total(self): return self.unit_cost()',
      });
      assert.equal(batch.harness.remaining, 5);
      assert.deepEqual(batch.rangeRecoveries, [{ index: 2, requestedEnd: 50, actualEnd: 6 }]);
      assert.equal(batch.evidence[1].end, 6);
      const range = await result({
        action: 'read',
        harnessMode: 'fixed',
        harnessId: 'range-anchors',
        filePath: 'models.py',
        startLine: 2,
        endLine: 2,
      });
      const [item] = range.evidence;
      assert.deepEqual(item.localCallers, [
        { callee: 'Bill.unit_cost', symbol: 'Bill.total', line: 3 },
      ]);
      assert.equal(item.callerContext.content, '    def total(self): return self.unit_cost()');
      assert.deepEqual(item.editAnchor, { line: 2, old: item.content });
      assert.equal(range.harness.remaining, 5);
      assert.ok(
        range.harness.guidance.includes(
          'Copy exact line endings in old and new. For CRLF use \\r\\n in JSON.'
        )
      );
      assert.match(range.harness.guidance, /unique old text within one excerpt.*gapBefore/);
      const preview = await result({
        action: 'inspect',
        mode: 'graph',
        query: 'order_total',
        harnessMode: 'fixed',
        harnessId: 'short-preview',
        maxLines: 1,
      });
      assert.equal(preview.evidence[0].content, 'def order_total(n):');
      assert.equal(preview.harness.batchedReads, 0);
      const invalidInspect = await call({
        action: 'inspect',
        mode: 'auto',
        query: 'bill',
        queries: ['price'],
        harnessId: 'range-anchors',
        harnessMode: 'fixed',
      });
      assert.equal(invalidInspect.isError, true);
      assert.match(invalidInspect.content[0].text, /one query for inspect/);
      const config = await result({
        action: 'read',
        harnessMode: 'fixed',
        harnessId: 'range-anchors',
        filePath: 'config.py',
        startLine: 1,
        endLine: 2,
      });
      assert.equal(config.harness.remaining, 4);
      assert.equal(config.evidence[0].editContext[0].content, '    scale=2,\r\n)');
      const invalid = await call({
        action: 'prepareEdit',
        edits: [
          {
            filePath: 'models.py',
            old: 'return self.unit_cost()',
            new: 'return self.unit_cost(arg=arg=arg)',
          },
        ],
      });
      assert.equal(invalid.isError, true);
      const order = await result({
        action: 'inspect',
        mode: 'auto',
        scope: 'billing.py',
        query: 'order_total',
      });
      assert.equal(order.metadata.graph.effectiveMode, 'graph');
      assert.equal(order.evidence[0].content, 'def order_total(n):\r\n    return n * 2');
      const scoped = await result({
        action: 'graph',
        relation: 'callers',
        ref: order.targets[0].ref,
      });
      assert.deepEqual(scoped.relationships, []);
      const callers = await result({
        action: 'graph',
        relation: 'callers',
        symbol: 'order_total',
        filePath: 'billing.py',
      });
      assert.deepEqual(
        callers.targets.map(t => t.symbol),
        ['order_total', 'checkout']
      );
    } else {
      assert.ok(!graphStatus.metadata.graph.languages.includes('python'));
      assert.ok(
        (
          await call({
            action: 'graph',
            relation: 'callers',
            symbol: 'order_total',
            filePath: 'billing.py',
          })
        ).isError
      );
    }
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
      {
        const graphTool = (await client.listTools()).tools.find(t => t.name === 'local_graph');
        assert.ok(graphTool.annotations.readOnlyHint);
        assert.ok(graphTool.inputSchema.properties.relation.enum.includes('callers'));
        const task = { harnessId: 'agent-graph', harnessMode: 'fixed' };
        const graph = args =>
          client.callTool({
            name: 'local_graph',
            arguments: { ...task, projectPath: root, ...args },
          });
        const first = await graph({ query: 'price' });
        assert.ok(!first.isError, first.content[0].text);
        const found = first.structuredContent.data;
        assert.equal(found.metadata.graph.status, 'ready');
        assert.equal(found.metadata.graph.dense, false);
        assert.equal(found.harness.remaining, 5);
        const linked = await graph({ ref: found.targets[0].ref, relation: 'callers' });
        assert.ok(linked.structuredContent.data.targets.some(x => x.symbol === 'cart'));
        assert.equal(linked.structuredContent.data.harness.remaining, 4);
        assert.ok((await graph({ query: 'price', symbol: 'price' })).isError);
        assert.ok((await graph({ relation: 'path', symbol: 'cart' })).isError);
        assert.ok((await graph({ query: 'price', action: 'search' })).isError);
        assert.ok((await graph({ query: 'price', maxTargets: 6 })).isError);
        const read = await result({ ...task, action: 'read', ref: found.targets[0].ref });
        assert.equal(read.harness.remaining, 3);
      }
      {
        const task = { harnessMode: 'fixed', harnessId: 'lexical-cart' };
        const first = await result({ ...task, action: 'inspect', query: 'price' });
        assert.equal(first.harness.remaining, 5);
        assert.equal(first.metadata.graph, undefined);
        const graph = await result({
          harnessId: task.harnessId,
          action: 'graph',
          ref: first.evidence.find(x => x.symbol === 'price').ref,
          relation: 'callers',
        });
        assert.equal(graph.harness.remaining, 4);
        assert.ok(graph.targets.some(t => t.symbol === 'cart'));
        assert.equal((await result({ ...task, action: 'checkEdits' })).harness.remaining, 4);
      }
      const task = {
        harnessId: 'cart-repair',
        ...(require(runtime).runtimeCapabilities.explorationHarness >= 2
          ? { harnessMode: 'fixed' }
          : {}),
      };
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
