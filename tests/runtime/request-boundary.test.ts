import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import {
  MAX_JSON_BODY_BYTES,
  parseBoundedJsonBody,
  RequestBodyError,
} from '../../src/security/requestBody.js';

class MockRequest extends EventEmitter {
  headers: Record<string, string> = {};
  body?: unknown;
  resume(): this { return this; }
}

test('bounded JSON parser accepts a valid object stream', async () => {
  const req = new MockRequest();
  const pending = parseBoundedJsonBody(req as never);
  req.emit('data', Buffer.from('{"query":"hello"}'));
  req.emit('end');
  assert.deepEqual(await pending, { query: 'hello' });
});

test('bounded JSON parser rejects oversized content-length before reading', async () => {
  const req = new MockRequest();
  req.headers['content-length'] = String(MAX_JSON_BODY_BYTES + 1);
  await assert.rejects(
    () => parseBoundedJsonBody(req as never),
    (error: unknown) => error instanceof RequestBodyError &&
      error.code === 'PAYLOAD_TOO_LARGE' && error.statusCode === 413,
  );
});

test('bounded JSON parser rejects oversized streamed and pre-parsed bodies', async () => {
  const req = new MockRequest();
  const pending = parseBoundedJsonBody(req as never);
  req.emit('data', Buffer.alloc(MAX_JSON_BODY_BYTES));
  req.emit('data', Buffer.from('x'));
  await assert.rejects(pending, (error: unknown) =>
    error instanceof RequestBodyError && error.code === 'PAYLOAD_TOO_LARGE');

  const parsed = new MockRequest();
  parsed.body = { payload: 'x'.repeat(MAX_JSON_BODY_BYTES) };
  await assert.rejects(
    () => parseBoundedJsonBody(parsed as never),
    (error: unknown) => error instanceof RequestBodyError &&
      error.code === 'PAYLOAD_TOO_LARGE',
  );
});

test('bounded JSON parser rejects malformed JSON and non-object roots', async () => {
  const malformed = new MockRequest();
  const malformedPending = parseBoundedJsonBody(malformed as never);
  malformed.emit('data', '{not-json');
  malformed.emit('end');
  await assert.rejects(malformedPending, /INVALID_JSON/);

  const array = new MockRequest();
  const arrayPending = parseBoundedJsonBody(array as never);
  array.emit('data', '[]');
  array.emit('end');
  await assert.rejects(arrayPending, /INVALID_BODY/);
});

test('bounded JSON parser rejects invalid content-length', async () => {
  const req = new MockRequest();
  req.headers['content-length'] = '-1';
  await assert.rejects(() => parseBoundedJsonBody(req as never), /INVALID_BODY/);
});

test('custom body limits apply equally to framework-preparsed JSON objects', async () => {
  const req = createMockRequest({
    method: 'POST',
    body: { description: 'x'.repeat(16 * 1024) },
  });
  await assert.rejects(
    () => parseBoundedJsonBody(req, 16 * 1024),
    (error: unknown) => error instanceof RequestBodyError &&
      error.code === 'PAYLOAD_TOO_LARGE',
  );
});
