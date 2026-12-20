#!/usr/bin/env node
import { readFileSync } from 'node:fs';

import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

import { createHttpServer } from './http.js';
import { readConfig } from './config.js';
import { FileChangeStore, type ChangeStore } from './changes.js';
import { MonarchSession, type MonarchAccess } from './session.js';
import { registerAccountTools } from './tools/accounts.js';
import { registerChangeTools } from './tools/changes.js';
import { registerPlanningTools } from './tools/planning.js';
import { registerRuleTools } from './tools/rules.js';
import { registerTransactionTools } from './tools/transactions.js';

interface PackageMetadata {
  readonly version: string;
}

function packageVersion(): string {
  const metadata = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
  ) as PackageMetadata;
  return metadata.version;
}

export function createServer(
  session: MonarchAccess = new MonarchSession(readConfig()),
  changes: ChangeStore = new FileChangeStore(),
): McpServer {
  const server = new McpServer(
    { name: 'monarch-money', version: packageVersion() },
    {
      cacheHints: { 'tools/list': { ttlMs: 3_600_000, cacheScope: 'private' } },
      instructions:
        'Use IDs returned by read tools. Preview transaction rules before applying them retroactively. Successful mutations return a durable local change_id; inspect it with get_change_history and reverse it with undo_change. Normal undo refuses to overwrite newer state; force only after inspection. This server cannot move money or make payments.',
    },
  );
  registerAccountTools(server, session, changes);
  registerTransactionTools(server, session, changes);
  registerPlanningTools(server, session, changes);
  registerRuleTools(server, session, changes);
  registerChangeTools(server, session, changes);
  return server;
}

function serveHttp(listen: string, authToken: string | undefined): void {
  if (!authToken) throw new Error('MONARCH_HTTP_LISTEN requires MONARCH_AUTH_TOKEN');
  const separator = listen.lastIndexOf(':');
  const host = listen.slice(0, separator) || undefined;
  const port = Number.parseInt(listen.slice(separator + 1), 10);
  // One session and one journal for every request: each request gets its own
  // MCP server instance, but they share the Monarch login and change records.
  const session = new MonarchSession(readConfig());
  const changes = new FileChangeStore();
  const server = createHttpServer(() => createServer(session, changes), { authToken });
  server.listen(port, host, () =>
    console.error(`monarch-money MCP ${packageVersion()} listening on http://${listen}/mcp`),
  );
  const close = () => server.close();
  process.on('SIGINT', close);
  process.on('SIGTERM', close);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const listen = process.env.MONARCH_HTTP_LISTEN?.trim();
  if (listen) {
    serveHttp(listen, process.env.MONARCH_AUTH_TOKEN?.trim());
  } else {
    const handle = serveStdio(() => createServer());
    const close = () => void handle.close();
    process.on('SIGINT', close);
    process.on('SIGTERM', close);
    console.error(`monarch-money MCP ${packageVersion()} listening on stdio`);
  }
}
