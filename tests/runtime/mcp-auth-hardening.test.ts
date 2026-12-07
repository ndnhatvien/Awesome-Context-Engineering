import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import test from 'node:test';
import { createHttpServerApp } from '../../src/mcp/httpServer.js';

test('Express MCP endpoints reject query-string-only and malformed bearer credentials', async () => {
  const app = createHttpServerApp('127.0.0.1');
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });

  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const queryToken = await fetch(`${baseUrl}/mcp?token=ace_fake_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(queryToken.status, 401);

    const malformedHeader = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Basic fake-token',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(malformedHeader.status, 401);

    const queryStats = await fetch(`${baseUrl}/mcp/stats?token=ace_fake_token`);
    assert.equal(queryStats.status, 401);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
});
