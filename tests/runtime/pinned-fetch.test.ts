import assert from 'node:assert/strict';
import test from 'node:test';
import { createPinnedLookup } from '../../src/security/pinnedFetch.js';
import { validateOutboundProviderUrl } from '../../src/security/urlSafety.js';

test('pinned lookup returns the validated IP without performing another DNS lookup', () => {
  const pinned = createPinnedLookup({ address: '93.184.216.34', family: 4 });
  let result: unknown;
  pinned('api.openai.com', {}, (error, address, family) => {
    assert.equal(error, null);
    result = { address, family };
  });
  assert.deepEqual(result, { address: '93.184.216.34', family: 4 });
});

test('pinned lookup supports all-address lookup callers without consulting DNS', () => {
  const pinned = createPinnedLookup({ address: '2606:4700:4700::1111', family: 6 });
  let result: unknown;
  pinned('api.openai.com', { all: true, verbatim: true }, (error, addresses) => {
    assert.equal(error, null);
    result = addresses;
  });
  assert.deepEqual(result, [{ address: '2606:4700:4700::1111', family: 6 }]);
});

test('host allowlist entries are exact unless wildcard is explicitly configured', async () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  await assert.rejects(
    () => validateOutboundProviderUrl('https://sub.api.openai.com/v1', { lookup }),
    /Invalid request URL/,
  );
  assert.equal(
    await validateOutboundProviderUrl('https://sub.provider.example/v1', {
      lookup,
      allowedHosts: ['*.provider.example'],
    }),
    'https://sub.provider.example/v1',
  );
  await assert.rejects(
    () => validateOutboundProviderUrl('https://provider.example/v1', {
      lookup,
      allowedHosts: ['*.provider.example'],
    }),
    /Invalid request URL/,
  );
});
