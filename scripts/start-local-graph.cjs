// Development launcher for adjacent, built checkouts. Published MCP continues
// to use its pinned CLI unless the operator explicitly sets a runtime path.
const path = require('node:path');
const fs = require('node:fs');

const runtime = path.resolve(
  process.env.AMBIANCE_CLI_RUNTIME_PATH ||
    path.join(__dirname, '../../AmbianceCLI/dist/src/runtime/api.js')
);
const server = path.resolve(__dirname, '../dist/src/cli.js');
if (!fs.existsSync(runtime) || !fs.existsSync(server))
  throw Error('Build AmbianceCLI and AmbianceMCP first or set AMBIANCE_CLI_RUNTIME_PATH.');
if (require(runtime).runtimeCapabilities?.localCodeGraph?.version !== 1)
  throw Error('Expected an Ambiance CLI build with graph support.');
process.env.AMBIANCE_CLI_RUNTIME_PATH = runtime;
process.env.USE_LOCAL_EMBEDDINGS ??= 'false';
process.env.AMBIANCE_SKIP_INDEXING ??= 'true';
require(server).main([]).catch(error => {
  process.stderr.write(String(error) + '\n');
  process.exitCode = 1;
});
