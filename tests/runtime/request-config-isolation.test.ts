import assert from 'node:assert/strict';
import test from 'node:test';
import { applyRequestOverrides } from '../../src/cloud/overrides.js';
import { getRuntimeConfigValue, runWithRequestConfig } from '../../src/cloud/requestConfig.js';

test('request provider overrides remain isolated across concurrent invocations', async () => {
  const first = await applyRequestOverrides({
    'x-embeddings-api-key': 'request-one-secret',
    'x-embeddings-base-url': 'https://one.example/v1',
    'x-embeddings-model': 'one-model',
  }, undefined, {
    allowedHosts: ['one.example'],
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const second = await applyRequestOverrides({
    'x-embeddings-api-key': 'request-two-secret',
    'x-embeddings-base-url': 'https://two.example/v1',
    'x-embeddings-model': 'two-model',
  }, undefined, {
    allowedHosts: ['two.example'],
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });

  const [firstValue, secondValue] = await Promise.all([
    runWithRequestConfig(first, async () => {
      await new Promise((resolve) => setTimeout(resolve, 15));
      return [
        getRuntimeConfigValue('EMBEDDINGS_API_KEY'),
        getRuntimeConfigValue('EMBEDDINGS_BASE_URL'),
        getRuntimeConfigValue('EMBEDDINGS_MODEL'),
      ];
    }),
    runWithRequestConfig(second, async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return [
        getRuntimeConfigValue('EMBEDDINGS_API_KEY'),
        getRuntimeConfigValue('EMBEDDINGS_BASE_URL'),
        getRuntimeConfigValue('EMBEDDINGS_MODEL'),
      ];
    }),
  ]);

  assert.deepEqual(firstValue, ['request-one-secret', 'https://one.example/v1', 'one-model']);
  assert.deepEqual(secondValue, ['request-two-secret', 'https://two.example/v1', 'two-model']);
  assert.notEqual(process.env.EMBEDDINGS_API_KEY, 'request-one-secret');
  assert.notEqual(process.env.EMBEDDINGS_API_KEY, 'request-two-secret');
});

test('request provider overrides reject unsafe URL schemes and malformed values', async () => {
  await assert.rejects(
    () => applyRequestOverrides({ 'x-embeddings-base-url': 'javascript:alert(1)' }),
    /Invalid request URL/,
  );
  await assert.rejects(
    () => applyRequestOverrides({ 'x-rerank-api-key': 'bad\nvalue' }),
    /Invalid request configuration/,
  );
  await assert.rejects(
    () => applyRequestOverrides({ 'x-supabase-url': 'http://127.0.0.1:54321' }),
    /Invalid request URL/,
  );
  await assert.rejects(
    () => applyRequestOverrides({ 'x-embeddings-base-url': 'http://metadata.google.internal/' }),
    /Invalid request URL/,
  );
});
