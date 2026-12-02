import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FactoryStatus } from '../status.js';
import { DASHBOARD_HTML } from './page.js';

/**
 * The factory's dashboard: one page that polls /api/status, and the on/off switch.
 * Binds to 127.0.0.1 by default. The switch needs an `X-Factory: 1` header, which a
 * form on another site cannot send, so a web page you visit cannot turn the factory on.
 */
export interface Dashboard {
  url: string;
  close(): Promise<void>;
}

export function startDashboard(status: FactoryStatus, o: { host: string; port: number }): Promise<Dashboard> {
  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname;
    if (req.method === 'GET' && path === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(DASHBOARD_HTML);
      return;
    }
    if (req.method === 'GET' && path === '/api/status') return json(res, 200, status.snapshot());
    if (req.method === 'POST' && (path === '/api/on' || path === '/api/off')) {
      if (req.headers['x-factory'] !== '1') return json(res, 403, { error: 'missing X-Factory header' });
      if (!status.setOn(path === '/api/on')) return json(res, 409, status.snapshot());
      return json(res, 200, status.snapshot());
    }
    json(res, 404, { error: 'not found' });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(o.port, o.host, () => {
      const { port } = server.address() as AddressInfo;
      resolve({ url: `http://${o.host}:${port}`, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}
