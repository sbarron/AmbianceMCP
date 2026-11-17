const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkReleaseTag } = require('../../scripts/check-release-tag.cjs');

test('a prerelease cannot be published under the latest tag', () => {
  for (const version of ['0.4.0-rc.1', '1.0.0-beta.2', '1.0.0-alpha']) {
    assert.throws(() => checkReleaseTag(version), /prerelease/);
    assert.throws(() => checkReleaseTag(version, 'latest'), /prerelease/);
  }
});

test('explicit prerelease tags and stable latest publications are allowed', () => {
  for (const tag of ['rc', 'beta', 'alpha']) {
    assert.doesNotThrow(() => checkReleaseTag('0.4.0-rc.1', tag));
  }
  assert.doesNotThrow(() => checkReleaseTag('0.4.0', 'latest'));
});
