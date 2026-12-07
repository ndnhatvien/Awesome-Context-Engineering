import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPinnedLookup,
  resolvePinnedProviderAddress,
} from '../../src/security/pinnedFetch.js';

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

  const allAddresses = await new Promise<Array<{ address: string; family: number }>>(
    (resolve, reject) => {
      lookup(pinned.hostname, { all: true }, (error, addresses) => {
        if (error) reject(error);
        else resolve(addresses as Array<{ address: string; family: number }>);
      });
    },
  );
  assert.deepEqual(allAddresses, [{ address: '93.184.216.34', family: 4 }]);
});

test('pinned lookup refuses a hostname other than the validated TLS host', async () => {
  const lookup = createPinnedLookup('api.openai.com', {
    address: '93.184.216.34',
    family: 4,
  });

  await new Promise<void>((resolve, reject) => {
    lookup('attacker.example', {}, (error) => {
      if (error) resolve();
      else reject(new Error('Unexpected hostname was accepted'));
    });
  });
});

test('pinned resolution rejects mixed public and private DNS answers', async () => {
  await assert.rejects(
    () =>
      resolvePinnedProviderAddress('https://api.openai.com/v1', {
        lookup: async () => [
          { address: '93.184.216.34', family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
    /Invalid request URL/,
  );
});
