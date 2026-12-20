import { timingSafeEqual } from 'node:crypto';
import { type IncomingMessage, type Server, type ServerResponse, createServer } from 'node:http';
import { Readable } from 'node:stream';

import { type McpServer, createMcpHandler } from '@modelcontextprotocol/server';

export interface HttpOptions {
  /** Every /mcp request must send `Authorization: Bearer <authToken>`. */
  readonly authToken: string;
}

function authorized(header: string | undefined, token: string): boolean {
  const expected = Buffer.from(`Bearer ${token}`);
  const given = Buffer.from(header ?? '');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

function toRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (Array.isArray(value)) for (const item of value) headers.append(name, item);
    else if (value !== undefined) headers.set(name, value);
  }
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  return new Request(new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`), {
    method: req.method ?? 'GET',
    headers,
    ...(hasBody ? { body: Readable.toWeb(req) as ReadableStream, duplex: 'half' } : {}),
  } as RequestInit);
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (!response.body) {
    res.end();
    return;
  }
  const body = Readable.fromWeb(response.body as never);
  res.on('close', () => body.destroy());
  body.pipe(res);
}

/**
 * Streamable HTTP at /mcp behind one static bearer, and GET /healthz. Each
 * request gets a server from `factory`, so share state (session, journal)
 * through the factory's closure.
 */
export function createHttpServer(factory: () => McpServer, options: HttpOptions): Server {
  const handler = createMcpHandler(factory);
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (path === '/healthz' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/plain' }).end('ok\n');
      return;
    }
    if (path !== '/mcp') {
      res.writeHead(404).end();
      return;
    }
    if (!authorized(req.headers.authorization, options.authToken)) {
      res.writeHead(401, { 'www-authenticate': 'Bearer' }).end();
      return;
    }
    handler
      .fetch(toRequest(req))
      .then((response) => send(res, response))
      .catch((error: unknown) => {
        console.error('monarch-mcp HTTP request failed', error);
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
  });
  server.on('close', () => void handler.close());
  return server;
}
