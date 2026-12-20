import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

import { FileChangeStore } from '../src/changes.js';
import { createHttpServer } from '../src/http.js';
import { createServer } from '../src/server.js';
import type { MonarchAccess, MonarchClient } from '../src/session.js';

const fakeClient = {
  getAccounts: async () => ({ accounts: [], householdPreferences: { id: 'household-1' } }),
} as unknown as MonarchClient;
const access: MonarchAccess = {
  read: async (operation) => operation(fakeClient),
  write: async (operation) => operation(fakeClient),
};

async function withHttp(callback: (origin: string) => Promise<void>): Promise<void> {
  const directory = mkdtempSync(join(tmpdir(), 'monarch-mcp-http-'));
  const changes = new FileChangeStore(directory);
  const server = createHttpServer(() => createServer(access, changes), { authToken: 'bearer-1' });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await callback(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  }
}

test('serves every tool over HTTP to a caller with the bearer', async () => {
  await withHttp(async (origin) => {
    const transport = new StreamableHTTPClientTransport(new URL(`${origin}/mcp`), {
      requestInit: { headers: { authorization: 'Bearer bearer-1' } },
    });
    const client = new Client({ name: 'monarch-mcp-http-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      assert.equal((await client.listTools()).tools.length, 46);
      const result = await client.callTool({ name: 'get_accounts', arguments: {} });
      assert.notEqual(result.isError, true);
    } finally {
      await client.close();
    }
  });
});

test('refuses /mcp without the bearer and answers health checks', async () => {
  await withHttp(async (origin) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    for (const authorization of [undefined, 'Bearer wrong', 'bearer-1']) {
      const response = await fetch(`${origin}/mcp`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(authorization ? { authorization } : {}),
        },
        body,
      });
      assert.equal(response.status, 401);
    }
    const health = await fetch(`${origin}/healthz`);
    assert.equal(health.status, 200);
  });
});
