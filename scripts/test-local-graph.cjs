// Run the real stdio integration against a developer's matching built CLI.
const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const path = require('node:path');
const runtime = path.resolve(
  process.env.AMBIANCE_CLI_RUNTIME_PATH ||
    path.join(__dirname, '../../AmbianceCLI/dist/src/runtime/api.js')
);
const languages = require(runtime).runtimeCapabilities?.localCodeGraph?.languages || [];
for (const lang of ['javascript', 'typescript', 'python', 'go', 'rust', 'csharp', 'cpp', 'c'])
  assert.ok(
    languages.includes(lang),
    'Build a matching Ambiance CLI checkout with ' + lang + ' support.'
  );
execFileSync(process.execPath, ['--test', path.join(__dirname, '../tests/mcp/graph.test.cjs')], {
  env: { ...process.env, AMBIANCE_CLI_RUNTIME_PATH: runtime },
  stdio: 'inherit',
});
