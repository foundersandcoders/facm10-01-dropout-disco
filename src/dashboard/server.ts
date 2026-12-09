import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readCeoView, type CeoView } from '../ceo/state.js';
import type { FactoryStatus, Snapshot } from '../status.js';
import { scanBox, type BoxSession } from './box.js';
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

/**
 * What /api/status returns: the factory's state, every Claude session on the box, and
 * the CEO's last look (null when the CEO has never run, or the server has no work dir).
 */
export type StatusResponse = Snapshot & { box: BoxSession[]; ceo?: CeoView | null };

export function startDashboard(status: FactoryStatus, o: { host: string; port: number; agentHome?: string; contextWindow?: number; workDir?: string }): Promise<Dashboard> {
  // The box scan reads ps and transcripts; at most once every 3 s, however many dashboards poll.
  let box: { at: number; sessions: BoxSession[] } = { at: 0, sessions: [] };
  const withBox = (): StatusResponse => {
    if (Date.now() - box.at > 3000) {
      const homes = [process.env['HOME'] ?? '', ...(o.agentHome ? [o.agentHome] : [])].filter(Boolean);
      box = { at: Date.now(), sessions: scanBox({ homes, contextWindow: o.contextWindow }) };
    }
    const snap = status.snapshot();
    const ours = new Set(snap.agents.map((a) => a.pid));
    return { ...snap, box: box.sessions.filter((s) => !ours.has(s.pid)), ceo: o.workDir ? readCeoView(o.workDir) : null };
  };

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
    if (req.method === 'GET' && path === '/api/status') return json(res, 200, withBox());
    if (req.method === 'POST' && (path === '/api/on' || path === '/api/off')) {
      if (req.headers['x-factory'] !== '1') return json(res, 403, { error: 'missing X-Factory header' });
      if (!status.setOn(path === '/api/on')) return json(res, 409, withBox());
      return json(res, 200, withBox());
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
