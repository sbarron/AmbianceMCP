/** Install tarballs in an isolated consumer; do not rely on source folders or global links. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { checkStdio } = require('../tests/mcp/stdio.cjs');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const assert = require('node:assert/strict');
const { createRequire } = require('node:module');
const { createHash } = require('node:crypto');

async function checkDiscovery(installed, fixture, home) {
  const entry = path.join(installed, 'dist/src/cli.js');
  const env = {
    ...process.env,
    WORKSPACE_FOLDER: fixture,
    AMBIANCE_HOME: home,
    LOG_LEVEL: 'silent',
    USE_LOCAL_EMBEDDINGS: 'false',
  };
  const client = new Client({ name: 'packed-discovery', version: '1' });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [entry], cwd: fixture, env })
  );
  try {
    const query = 'fixture anchor';
    const cli = spawnSync(process.execPath, [entry, 'explore', 'discover', query, '--json'], {
      cwd: fixture,
      env,
      encoding: 'utf8',
      timeout: 30000,
    });
    if (cli.status !== 0)
      throw Error(`Installed discovery failed: ${cli.error || cli.stderr || cli.stdout}`);
    const cliResult = JSON.parse(cli.stdout);
    const get = async args => {
      const reply = await client.callTool({ name: 'local_explore', arguments: args });
      assert.equal(reply.structuredContent?.success, true, JSON.stringify(reply.content));
      return reply.structuredContent.data;
    };
    const mcp = await get({ action: 'discover', query });
    const ranks = result =>
      result.targets.map(({ file, symbol, start, end }) => [file, symbol, start, end]);
    assert.ok(cliResult.targets.some(target => target.symbol === 'fixtureAnchor'));
    assert.deepEqual(ranks(mcp), ranks(cliResult));
    const ref = cliResult.targets.find(target => target.symbol === 'fixtureAnchor').ref;
    assert.ok(ref);
    const read = await get({ action: 'read', ref });
    assert.ok(
      read.evidence.some(item => item.completeSymbol && item.content.includes("return 'installed'"))
    );
    const graph = spawnSync(
      process.execPath,
      [entry, 'graph', 'build', '--project-path', fixture, '--json'],
      { cwd: fixture, env, encoding: 'utf8', timeout: 30000 }
    );
    assert.equal(graph.status, 0, graph.stderr || graph.stdout);
    assert.equal(JSON.parse(graph.stdout).status, 'ready');
    const task = { harnessId: 'packed-p0', harnessMode: 'fixed' };
    const inspection = await get({
      ...task,
      action: 'inspect',
      mode: 'auto',
      query: 'fixtureAnchor',
    });
    assert.equal(inspection.metadata.graph.effectiveMode, 'graph');
    assert.ok(!inspection.metadata.graph.dense);
    assert.equal(inspection.harness.remaining, 5);
    assert.ok(inspection.evidence.some(e => e.file === 'source.ts'));
    const repeat = await get({ ...task, action: 'read', ref: inspection.targets[0].ref });
    assert.equal(repeat.harness.remaining, 4);
    assert.equal(repeat.harness.omitted, 1);
    assert.equal(repeat.evidence.length, 0);
    const files = await get({ action: 'inventory', query: 'source.ts' });
    assert.deepEqual(files.inventory.files, ['source.ts']);
    return {
      matchedRankedTargets: mcp.targets.length,
      cliReferenceReadOverMcp: true,
      graphAndFixedP0: true,
      inventory: true,
    };
  } finally {
    await client.close();
  }
}

function npm(args, cwd) {
  const npmCli = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'),
  ].find(candidate => candidate && fs.existsSync(candidate));
  if (!npmCli) throw Error('Run this check through npm run test:release.');
  const result = spawnSync(process.execPath, [npmCli, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 180000,
    windowsHide: true,
  });
  if (result.status !== 0)
    throw Error(`npm ${args[0]} failed: ${result.error || result.stderr || result.stdout}`);
  return result.stdout;
}

async function main() {
  delete process.env.AMBIANCE_CLI_RUNTIME_PATH;
  const repo = path.resolve(__dirname, '..');
  const args = process.argv.slice(2);
  const registryCli = args.includes('--registry-cli');
  const [cliArg, mcpArg, ...extra] = args.filter(arg => arg !== '--registry-cli');
  const cliTarball = cliArg || process.env.AMBIANCE_CLI_TARBALL;
  if (!cliTarball || extra.length)
    throw Error('Usage: npm run test:release -- <CLI.tgz> [MCP.tgz] [--registry-cli]');
  const cliFile = path.resolve(cliTarball);
  if (!fs.existsSync(cliFile)) throw Error(`Missing CLI tarball: ${cliFile}`);
  const reportPath = path.resolve(
    process.env.AMBIANCE_RELEASE_REPORT || path.join(repo, '.artifacts/release-acceptance.json')
  );
  const suppliedMcp = mcpArg && path.resolve(mcpArg);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ambiance-mcp-release-'));
  try {
    const packed = npm(['pack', '--ignore-scripts', '--json', '--pack-destination', root], repo);
    const manifest = JSON.parse(packed.slice(packed.indexOf('[')))[0];
    if (manifest.files.some(file => /dist\/src\/(local|core|tools)\//.test(file.path)))
      throw Error('MCP tarball contains a duplicate engine');
    const packedFile = path.join(root, manifest.filename);
    const mcpFile =
      suppliedMcp || path.join(path.dirname(reportPath), manifest.shasum, manifest.filename);
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    if (!suppliedMcp && !fs.existsSync(mcpFile)) {
      fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
      fs.copyFileSync(packedFile, mcpFile, fs.constants.COPYFILE_EXCL);
    }
    assert.deepEqual(
      fs.readFileSync(mcpFile),
      fs.readFileSync(packedFile),
      'MCP archive differs from the current build. Pack it in a fresh release directory.'
    );
    const digest = (file, algorithm, encoding) =>
      createHash(algorithm).update(fs.readFileSync(file)).digest(encoding);
    const cliSha256 = digest(cliFile, 'sha256', 'hex');
    const cliIntegrity = 'sha512-' + digest(cliFile, 'sha512', 'base64');
    const consumer = path.join(root, 'consumer');
    fs.mkdirSync(consumer);
    fs.writeFileSync(
      path.join(consumer, 'package.json'),
      JSON.stringify(
        {
          name: 'acceptance-consumer',
          version: '1.0.0',
          private: true,
          dependencies: {
            ...(registryCli
              ? {}
              : { '@jackjackstudios/ambiance-cli': `file:${cliFile.replace(/\\/g, '/')}` }),
            '@jackjackstudios/ambiance-mcp': `file:${mcpFile.replace(/\\/g, '/')}`,
          },
        },
        null,
        2
      )
    );
    const installArgs = ['install', '--package-lock', '--omit=dev', '--no-audit', '--no-fund'];
    if (registryCli) installArgs.push('--registry=https://registry.npmjs.org');
    npm(installArgs, consumer);
    const lock = JSON.parse(fs.readFileSync(path.join(consumer, 'package-lock.json'), 'utf8'));
    const cliEntry = lock.packages['node_modules/@jackjackstudios/ambiance-cli'];
    assert.equal(cliEntry.integrity, cliIntegrity);
    assert.equal(
      cliIntegrity,
      require('../package-lock.json').packages['node_modules/@jackjackstudios/ambiance-cli']
        .integrity
    );
    if (registryCli) {
      assert.equal(
        cliEntry.resolved,
        `https://registry.npmjs.org/@jackjackstudios/ambiance-cli/-/ambiance-cli-${cliEntry.version}.tgz`
      );
    }
    assert.equal(
      lock.packages['node_modules/@jackjackstudios/ambiance-mcp'].integrity,
      manifest.integrity
    );
    const installed = path.join(consumer, 'node_modules/@jackjackstudios/ambiance-mcp');
    const fromMcp = createRequire(path.join(installed, 'package.json'));
    const fromConsumer = createRequire(path.join(consumer, 'package.json'));
    const cliPackage = fromMcp.resolve('@jackjackstudios/ambiance-cli/package.json');
    assert.equal(
      fs.realpathSync(cliPackage),
      fs.realpathSync(fromConsumer.resolve('@jackjackstudios/ambiance-cli/package.json')),
      'MCP and the consumer must resolve the same verified CLI package'
    );
    const cliVersion = JSON.parse(fs.readFileSync(cliPackage, 'utf8')).version;
    const mcpPackage = JSON.parse(fs.readFileSync(path.join(installed, 'package.json'), 'utf8'));
    assert.equal(cliVersion, mcpPackage.dependencies['@jackjackstudios/ambiance-cli']);
    if (fs.existsSync(path.join(installed, 'src')))
      throw Error('Installed package unexpectedly relies on source');
    const fixture = path.join(root, 'fixture');
    fs.mkdirSync(fixture);
    fs.writeFileSync(path.join(fixture, 'package.json'), '{"name":"fixture"}');
    fs.writeFileSync(
      path.join(fixture, 'source.ts'),
      "export function fixtureAnchor() { return 'installed'; }\n"
    );
    const result = await checkStdio(installed, fixture, path.join(root, 'home'));
    const discovery = await checkDiscovery(installed, fixture, path.join(root, 'home'));
    const alias = spawnSync(
      process.execPath,
      [
        path.join(installed, 'dist/src/cli.js'),
        'context',
        '--query',
        'fixtureAnchor',
        '--format',
        'json',
        '--project-path',
        fixture,
        '--no-embeddings',
      ],
      {
        cwd: fixture,
        encoding: 'utf8',
        timeout: 30000,
        env: {
          ...process.env,
          USE_LOCAL_EMBEDDINGS: 'false',
          LOG_LEVEL: 'silent',
          AMBIANCE_HOME: path.join(root, 'home'),
        },
      }
    );
    if (alias.status !== 0 || !JSON.parse(alias.stdout).success)
      throw Error(`CLI forwarding failed: ${alias.stderr}`);
    const report = {
      ...result,
      discovery,
      packageBytes: manifest.size,
      unpackedBytes: manifest.unpackedSize,
      installedWithoutSources: true,
      cliForwarding: true,
      cliVersion,
      mcpVersion: mcpPackage.version,
      suppliedCliResolvedByMcp: true,
      cliSource: registryCli ? 'registry' : 'local-tarball',
      cliResolved: cliEntry.resolved,
      cliTarball: cliFile,
      mcpTarball: mcpFile,
      cliTarballSha256: cliSha256,
      mcpTarballSha256: digest(packedFile, 'sha256', 'hex'),
      cliIntegrity,
      mcpIntegrity: manifest.integrity,
    };
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
    console.log(JSON.stringify(report, null, 2));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
