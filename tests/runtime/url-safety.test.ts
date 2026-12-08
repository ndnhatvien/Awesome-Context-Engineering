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
  for (const authEndpoint of [
    'https://connect.linux.do/oauth2/token',
    'https://connect.linux.do/api/user',
    'https://connect.linux.do/.well-known/openid-configuration',
    'https://api.resend.com/emails',
  ]) {
    assert.equal(
      await validateOutboundProviderUrl(authEndpoint, { lookup }),
      authEndpoint,
    );
  }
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

test('reserved and documentation IPv4/IPv6 ranges are rejected', async () => {
  for (const address of [
    '192.31.196.1',
    '192.52.193.1',
    '192.175.48.1',
    '3fff::1',
    'fec0::1',
    '5f00::1',
  ]) {
    await assert.rejects(
      () => validateOutboundProviderUrl('https://api.openai.com/v1', {
        lookup: async () => [{ address, family: address.includes(':') ? 6 : 4 }],
      }),
      /Invalid request URL/,
    );
  }
});
