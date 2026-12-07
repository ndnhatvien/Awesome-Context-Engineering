import assert from 'node:assert/strict';
import test from 'node:test';
import { isPublicAddress, validateOutboundProviderUrl } from '../../src/security/urlSafety.js';

test('public address classifier rejects private, loopback, link-local and special ranges', () => {
  for (const address of [
    '0.0.0.0',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '169.254.169.254',
    '172.16.0.1',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '::',
    '::1',
    'fc00::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }

  assert.equal(isPublicAddress('93.184.216.34'), true);
  assert.equal(isPublicAddress('2606:4700:4700::1111'), true);
});

test('provider URL validation requires HTTPS and an allowed hostname', async () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  await assert.rejects(
    () => validateOutboundProviderUrl('http://api.openai.com/v1', { lookup }),
    /Invalid request URL/,
  );
  await assert.rejects(
    () => validateOutboundProviderUrl('https://attacker.example/v1', { lookup }),
    /Invalid request URL/,
  );
  await assert.rejects(
    () => validateOutboundProviderUrl('https://api.openai.com:8443/v1', { lookup }),
    /Invalid request URL/,
  );
  assert.equal(
    await validateOutboundProviderUrl('https://api.openai.com/v1', { lookup }),
    'https://api.openai.com/v1',
  );
});

test('provider URL validation rejects DNS answers that include any non-public address', async () => {
  await assert.rejects(
    () =>
      validateOutboundProviderUrl('https://api.openai.com/v1', {
        lookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '10.0.0.7', family: 4 },
        ],
      }),
    /Invalid request URL/,
  );
  await assert.rejects(
    () =>
      validateOutboundProviderUrl('https://api.openai.com/v1', {
        lookup: async () => {
          throw new Error('DNS failure');
        },
      }),
    /Invalid request URL/,
  );
});

test('custom provider hostnames require an explicit deployment allowlist', async () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  await assert.rejects(
    () => validateOutboundProviderUrl('https://embeddings.internal.example/v1', { lookup }),
    /Invalid request URL/,
  );
  assert.equal(
    await validateOutboundProviderUrl('https://embeddings.internal.example/v1', {
      lookup,
      allowedHosts: ['embeddings.internal.example'],
    }),
    'https://embeddings.internal.example/v1',
  );
});

import { createPinnedLookup, resolvePinnedProviderAddress } from '../../src/security/pinnedFetch.js';

test('wildcard allowlist entries do not authorize the apex or unrelated suffixes', async () => {
  const lookup = async () => [{ address: '93.184.216.34', family: 4 }];
  await assert.rejects(
    () => validateOutboundProviderUrl('https://supabase.co', { lookup, allowedHosts: ['*.supabase.co'] }),
    /Invalid request URL/,
  );
  await assert.rejects(
    () => validateOutboundProviderUrl('https://not-supabase.co', { lookup, allowedHosts: ['*.supabase.co'] }),
    /Invalid request URL/,
  );
  assert.equal(
    await validateOutboundProviderUrl('https://project.supabase.co', {
      lookup,
      allowedHosts: ['*.supabase.co'],
    }),
    'https://project.supabase.co',
  );
});

test('pinned resolution performs one DNS lookup and retains the validated address', async () => {
  let calls = 0;
  const pinned = await resolvePinnedProviderAddress('https://api.openai.com/v1', {
    lookup: async () => {
      calls += 1;
      return [{ address: '93.184.216.34', family: 4 }];
    },
  });
  assert.equal(calls, 1);
  assert.equal(pinned.address.address, '93.184.216.34');

  const lookup = createPinnedLookup(pinned.hostname, pinned.address);
  const resolved = await new Promise<{ address: string; family: number }>((resolve, reject) => {
    lookup(pinned.hostname, {}, (error, address, family) => {
      if (error) reject(error);
      else resolve({ address: String(address), family: Number(family) });
    });
  });
  assert.deepEqual(resolved, { address: '93.184.216.34', family: 4 });
});

test('pinned resolution rejects mixed public and private DNS answers', async () => {
  await assert.rejects(
    () => resolvePinnedProviderAddress('https://api.openai.com/v1', {
      lookup: async () => [
        { address: '93.184.216.34', family: 4 },
        { address: '169.254.169.254', family: 4 },
      ],
    }),
    /Invalid request URL/,
  );
});
