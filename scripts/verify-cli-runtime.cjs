// Run before packing so a development runtime override cannot mask an outdated dependency.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { dependencies } = require('../package.json');
const lock = require('../package-lock.json');
const name = '@jackjackstudios/ambiance-cli';
const expected = dependencies[name];
const installed = require('@jackjackstudios/ambiance-cli/package.json');
const runtime = require('@jackjackstudios/ambiance-cli/runtime');
const entry = lock.packages['node_modules/' + name];
assert.equal(lock.packages[''].dependencies[name], expected, 'CLI lock pin differs from manifest');
assert.equal(entry.version, expected, 'Locked CLI version differs from manifest');
assert.equal(installed.version, expected, 'Install the exact pinned CLI before building MCP');
assert.equal(runtime.runtimeApiVersion, 1);
assert.equal(runtime.runtimeCapabilities?.localCodeGraph?.sourceAware, true);
assert.equal(runtime.runtimeCapabilities?.localCodeGraph?.autoRouting, true);
assert.equal(runtime.runtimeCapabilities?.explorationHarness, 2);
assert.equal(runtime.runtimeCapabilities?.editAssistance, 1);
assert.equal(runtime.runtimeCapabilities?.sourceLineEndings, 1);
assert.equal(runtime.runtimeCapabilities?.postEditChecks, 1);
for (const language of ['javascript', 'typescript', 'python', 'go', 'rust', 'csharp', 'cpp', 'c'])
  assert.ok(runtime.runtimeCapabilities.localCodeGraph.languages.includes(language), language);
if (process.argv[2]) {
  const integrity = createHash('sha512').update(fs.readFileSync(process.argv[2])).digest('base64');
  assert.equal('sha512-' + integrity, entry.integrity, 'CLI archive differs from lockfile');
}
console.log('Verified installed graph and exploration runtime', expected);
