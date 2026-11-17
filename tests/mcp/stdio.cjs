const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

/** Raw stdio harness: every stdout line must be a JSON-RPC message. */
async function checkStdio(packageRoot, fixture, home) {
  fs.writeFileSync(
    path.join(fixture, 'upload-ui.ts'),
    'export const label = "Cancel upload after a retry";\n'
  );
  fs.writeFileSync(
    path.join(fixture, 'upload-retry.ts'),
    "import { abortUpload } from './upload-adapter-a';\nexport function retryUpload() { return abortUpload(); }\n"
  );
  fs.writeFileSync(
    path.join(fixture, 'upload-adapter-a.ts'),
    'export function abortUpload() { return "adapter-a"; }\n'
  );
  fs.writeFileSync(
    path.join(fixture, 'upload-adapter-b.ts'),
    'export function abortUpload() { return "adapter-b"; }\n'
  );
  const child = spawn(process.execPath, [path.join(packageRoot, 'dist/src/cli.js')], {
    cwd: fixture,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...process.env,
      WORKSPACE_FOLDER: fixture,
      USE_LOCAL_EMBEDDINGS: 'false',
      USE_LOCAL_STORAGE: 'false',
      AMBIANCE_HOME: home,
      LOG_LEVEL: 'silent',
      NODE_ENV: 'production',
      AMBIANCE_MCP_TOOLS: 'frontend,maintenance',
      OPENAI_API_KEY: '',
      AMBIANCE_API_KEY: '',
    },
  });
  let buffer = '',
    stderr = '',
    nextId = 0;
  const pending = new Map();
  const protocolErrors = [];
  child.stderr.on('data', data => {
    stderr += data;
  });
  child.stdout.on('data', data => {
    buffer += data;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      try {
        const message = JSON.parse(line);
        assert.equal(message.jsonrpc, '2.0');
        const callback = pending.get(message.id);
        if (callback) {
          pending.delete(message.id);
          callback(message);
        }
      } catch (error) {
        protocolErrors.push(`${error.message}: ${line.slice(0, 200)}`);
      }
    }
  });
  const request = (method, params) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error(`Timeout on ${method}; stderr=${stderr}`));
      }, 20000);
      pending.set(id, message => {
        clearTimeout(timer);
        message.error ? reject(Error(JSON.stringify(message.error))) : resolve(message.result);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const call = (name, args) => request('tools/call', { name, arguments: args });
  const validate = (result, budget = 3000) => {
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    assert.ok(Math.ceil(JSON.stringify(result).length / 4) <= budget);
    return result.structuredContent;
  };
  try {
    const initialized = await request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'raw-acceptance', version: '1' },
    });
    assert.equal(initialized.serverInfo.name, 'ambiance-mcp');
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n'
    );
    const listed = await request('tools/list', {});
    assert.ok(listed.tools.every(tool => tool.inputSchema && tool.outputSchema));
    const results = await Promise.all([
      call('local_context', {
        query: 'fixtureAnchor',
        taskType: 'understand',
        maxTokens: 1000,
        useEmbeddings: false,
      }),
      call('local_context', {
        query: 'fixtureAnchor',
        taskType: 'test',
        maxTokens: 3000,
        useEmbeddings: false,
      }),
    ]);
    for (let i = 0; i < results.length; i++) {
      const result = validate(results[i], i ? 3000 : 1000);
      assert.equal(result.success, true, JSON.stringify(result));
      assert.ok(JSON.stringify(result.data).includes('fixtureAnchor'));
      assert.equal(result.data.embeddingSync.enabled, false);
    }
    const explored = validate(
      await call('local_explore', { action: 'search', query: 'fixtureAnchor', maxTokens: 2000 }),
      9024
    );
    assert.equal(explored.success, true);
    assert.ok(explored.data.targets.length > 0);
    const inspected = validate(
      await call('local_explore', {
        action: 'read',
        sessionId: explored.data.sessionId,
        targetIds: [explored.data.targets[0].id],
        maxTokens: 2000,
      }),
      9024
    );
    assert.ok(inspected.data.evidence[0].content.includes('fixtureAnchor'));
    assert.equal(inspected.data.evidence[0].completeSymbol, true);
    const literal = validate(
      await call('local_explore', { action: 'search', query: 'cancel upload retry' }),
      13024
    );
    assert.equal(literal.data.targets.length, 0);
    assert.equal(literal.data.nextAction.action, 'discover');
    assert.equal(literal.data.nextAction.query, 'cancel upload retry');
    const found = validate(await call('local_explore', literal.data.nextAction), 13024);
    const handler = found.data.targets.find(t => t.file.endsWith('upload-retry.ts'));
    assert.ok(handler && handler.ref && handler.reason);
    const handlerRead = validate(
      await call('local_explore', { action: 'read', ref: handler.ref }),
      13024
    );
    assert.ok(handlerRead.data.evidence.some(e => e.content.includes('abortUpload')));
    const followed = validate(
      await call('local_explore', { action: 'follow', ref: handler.ref, relation: 'dependencies' }),
      13024
    );
    assert.equal(followed.success, true);
    const adapters = validate(
      await call('local_explore', { action: 'discover', query: 'abortUpload' }),
      13024
    ).data.targets.filter(t => /upload-adapter-[ab]\.ts$/.test(t.file));
    assert.equal(adapters.length, 2);
    const both = validate(
      await call('local_explore', {
        action: 'read',
        selections: adapters.map(t => ({ ref: t.ref })),
      }),
      13024
    );
    assert.ok(both.data.evidence.some(e => e.content.includes('adapter-a')));
    assert.ok(both.data.evidence.some(e => e.content.includes('adapter-b')));
    const partial = validate(
      await call('local_explore', {
        action: 'read',
        selections: [{ ref: adapters[0].ref }, { ref: 'bad-ref' }],
      }),
      13024
    );
    assert.equal(partial.data.results[0].outcome, 'delivered');
    assert.equal(partial.data.results[1].outcome, 'error');
    assert.ok(partial.data.evidence[0].content.includes('adapter-'));
    const tight = validate(
      await call('local_explore', {
        action: 'read',
        selections: adapters.map(t => ({ ref: t.ref })),
        maxTokens: 256,
      }),
      2048
    );
    assert.equal(tight.success, true, JSON.stringify(tight));
    assert.ok(JSON.stringify(tight.data).length <= 256 * 4);
    assert.equal(tight.truncated, false);
    assert.equal(tight.data.results?.length, 2, JSON.stringify(tight));
    assert.ok(tight.data.results.every(r => ['delivered', 'budget_deferred'].includes(r.outcome)));
    assert.ok(tight.data.evidence.every(e => e.completeSymbol && e.content.includes('return')));
    const direct = validate(
      await call('local_explore', {
        action: 'read',
        filePath: 'upload-retry.ts',
        symbol: 'retryUpload',
      }),
      13024
    );
    assert.ok(direct.data.evidence[0].content.includes('abortUpload'));
    const batched = validate(
      await call('local_explore', { action: 'discover', queries: ['retry upload', 'abortUpload'] }),
      13024
    );
    assert.deepEqual(
      batched.data.results.map(r => r.query),
      ['retry upload', 'abortUpload']
    );
    for (const args of [
      { action: 'discover', queries: [] },
      { action: 'discover', query: 'retry', queries: ['upload'] },
      { action: 'discover', query: 'retry', mode: 'bogus' },
      { action: 'search', query: 'retry', mode: 'bogus' },
      { action: 'unknown', query: 'retry' },
      { action: 'read', selections: {} },
    ]) {
      const invalidExplore = await call('local_explore', args);
      assert.equal(invalidExplore.isError, true);
      assert.equal(invalidExplore.structuredContent.success, false);
    }
    for (const [name, args] of [
      ['local_project_hints', {}],
      ['local_file_summary', { filePath: 'source.ts' }],
      ['local_project_manifest', { format: 'json', includeLines: true }],
      ['ast_grep_search', { pattern: 'fixtureAnchor', language: 'ts' }],
      [
        'local_debug_context',
        { logText: 'Error: fixtureAnchor failed at source.ts:1:1', useEmbeddings: false },
      ],
      ['frontend_insights', { subtree: '.' }],
      ['manage_embeddings', { action: 'status' }],
    ]) {
      const result = validate(await call(name, args));
      assert.equal(result.success, true, `${name}: ${JSON.stringify(result)}`);
    }
    const invalid = validate(
      await call('local_context', { query: 'fixtureAnchor', maxTokens: 'bad' })
    );
    assert.equal(invalid.error.code, 'INVALID_ARGUMENTS');
    const missing = await call('local_context', {
      query: 'fixtureAnchor',
      projectPath: path.join(fixture, 'missing'),
    });
    assert.equal(missing.isError, true);
    assert.equal(validate(missing).error.code, 'PROJECT_PATH_INVALID');
    const missingStatus = await call('local_runtime_status', {
      projectPath: path.join(fixture, 'missing'),
    });
    assert.equal(missingStatus.isError, true);
    assert.equal(validate(missingStatus).error.code, 'PROJECT_PATH_INVALID');
    assert.deepEqual(protocolErrors, []);
    return {
      success: true,
      tools: listed.tools.length,
      contextResponseChars: results.map(r => JSON.stringify(r).length),
      stdoutProtocolErrors: 0,
    };
  } finally {
    child.stdin.end();
    let forced = false;
    await new Promise(resolve => {
      if (child.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        forced = true;
        child.kill();
        resolve();
      }, 3000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    assert.equal(forced, false, 'Server failed to exit after stdin closed');
  }
}

module.exports = { checkStdio };
