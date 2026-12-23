const test = require('node:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { ListRootsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');
const { checkStdio } = require('./stdio.cjs');

test(
  'real runtime over stdio preserves protocol, all local tools, failures, and budgets',
  { timeout: 45000 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ambiance-mcp-stdio-'));
    try {
      const project = path.join(root, 'project');
      fs.mkdirSync(project);
      fs.writeFileSync(path.join(project, 'package.json'), '{"name":"fixture"}');
      fs.writeFileSync(
        path.join(project, 'source.ts'),
        "export function fixtureAnchor() { return 'fixture'; }\n"
      );
      await checkStdio(path.resolve(__dirname, '../..'), project, path.join(root, 'home'));
    } finally {
      await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 });
    }
  }
);

test('one stdio connection follows the client workspace and handles ambiguous roots', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ambiance-roots-'));
  const client = new Client({ name: 'roots-test', version: '1' }, { capabilities: { roots: {} } });
  try {
    const projects = ['old default', 'current project'].map(label => {
      const folder = path.join(root, label);
      fs.mkdirSync(folder);
      fs.writeFileSync(
        path.join(folder, 'source.ts'),
        `export function marker() { return "${label}"; }\n`
      );
      return folder;
    });
    let folders = [projects[1]];
    let requests = 0;
    client.setRequestHandler(ListRootsRequestSchema, () => {
      requests++;
      if (!folders) throw Error('Client workspace unavailable');
      return { roots: folders.map(folder => ({ uri: pathToFileURL(folder).href })) };
    });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path.resolve(__dirname, '../../dist/src/cli.js')],
        cwd: __dirname,
        env: {
          WORKSPACE_FOLDER: projects[0],
          AMBIANCE_HOME: path.join(root, 'home'),
          USE_LOCAL_EMBEDDINGS: 'false',
          LOG_LEVEL: 'silent',
        },
      })
    );
    const read = async projectPath => {
      const response = await client.callTool({
        name: 'local_explore',
        arguments: {
          action: 'read',
          filePath: 'source.ts',
          symbol: 'marker',
          projectPath,
        },
      });
      return response.structuredContent;
    };
    const marker = async projectPath => {
      const result = await read(projectPath);
      assert.equal(result.success, true, JSON.stringify(result));
      return result.data.evidence[0].content;
    };
    assert.equal(requests, 0);
    assert.match(await marker(), /return "current project"/);
    const missingRelative = await read('missing');
    assert.equal(missingRelative.error.code, 'PROJECT_PATH_INVALID');
    assert.ok(missingRelative.error.message.includes(path.join(projects[1], 'missing')));
    folders = [projects[0]];
    assert.match(await marker(), /return "old default"/);
    assert.match(await marker('.'), /return "old default"/);
    folders = projects;
    const ambiguous = await read();
    assert.equal(ambiguous.error.code, 'PROJECT_PATH_REQUIRED');
    assert.ok(projects.every(folder => ambiguous.error.message.includes(folder)));
    assert.match(ambiguous.error.recovery, /absolute path/);
    const beforeExplicit = requests;
    assert.match(await marker(projects[1]), /return "current project"/);
    assert.equal(requests, beforeExplicit);
    for (const unavailable of [[], null]) {
      folders = unavailable;
      assert.equal((await read()).error.code, 'PROJECT_PATH_REQUIRED');
    }
  } finally {
    await client.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
