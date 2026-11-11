import { createServer, type Server } from 'node:http';
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, createReadStream } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Logger } from './types.js';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
};

export interface StaticServer {
  port: number;
  url: string;
  close(): Promise<void>;
}

/**
 * Serves `dir` as a single-page app: files as they are, anything else without a file
 * extension falls back to index.html. Files are read per request, so the directory can
 * be replaced while the server runs. `port` 0 picks a free port.
 */
export function serveStatic(dir: string, port: number, host = '127.0.0.1'): Promise<StaticServer> {
  const root = resolve(dir);
  const server: Server = createServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405).end();
      return;
    }
    let pathname: string;
    try {
      pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const candidate = normalize(join(root, pathname));
    if (candidate !== root && !candidate.startsWith(root + sep)) {
      res.writeHead(403).end();
      return;
    }
    let file = candidate;
    const isFile = (p: string) => existsSync(p) && statSync(p).isFile();
    if (!isFile(file)) {
      const index = join(candidate, 'index.html');
      if (isFile(index)) file = index;
      else if (extname(pathname) === '' && isFile(join(root, 'index.html'))) file = join(root, 'index.html');
      else {
        const empty = !isFile(join(root, 'index.html'));
        res.writeHead(empty ? 503 : 404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(empty ? 'No passing build yet.' : 'Not found');
        return;
      }
    }
    res.writeHead(200, {
      'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
      'cache-control': 'no-store',
    });
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    createReadStream(file)
      .on('error', () => res.destroy())
      .pipe(res);
  });

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      server.on('error', () => {
        /* per-connection errors must not crash the factory */
      });
      const actual = (server.address() as AddressInfo).port;
      resolvePromise({
        port: actual,
        url: `http://127.0.0.1:${actual}`,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
            server.closeAllConnections();
          }),
      });
    });
  });
}

/** Replaces the contents of `previewDir` with `distDir`. `.gitkeep` survives. */
export function replacePreviewDir(distDir: string, previewDir: string): void {
  if (!existsSync(join(distDir, 'index.html'))) {
    throw new Error(`build output has no index.html: ${distDir}`);
  }
  mkdirSync(previewDir, { recursive: true });
  for (const entry of readdirSync(previewDir)) {
    if (entry === '.gitkeep') continue;
    rmSync(join(previewDir, entry), { recursive: true, force: true });
  }
  cpSync(distDir, previewDir, { recursive: true });
}

export interface Preview {
  /** Copies a passing build into the preview directory and makes sure it is being served. */
  publish(distDir: string): Promise<void>;
  /** The port actually bound, or null while the server is not up. */
  port(): number | null;
  /** Resolves once the initial listen attempt has finished (either way). */
  ready(): Promise<void>;
  stop(): Promise<void>;
}

/**
 * Serves `previewDir` on `port` for the life of the process, starting right away so
 * that the last passing build of an earlier run stays reachable. If the port is taken
 * the error is logged and the next `publish` tries again; the factory keeps running.
 */
export function createPreview(opts: { previewDir: string; port: number; host?: string; log?: Logger }): Preview {
  const log = opts.log ?? (() => {});
  let server: StaticServer | null = null;
  let stopped = false;

  const start = async (): Promise<void> => {
    if (server || stopped) return;
    try {
      mkdirSync(opts.previewDir, { recursive: true });
      const s = await serveStatic(opts.previewDir, opts.port, opts.host ?? '0.0.0.0');
      if (stopped) await s.close();
      else server = s;
    } catch (err) {
      log(`[preview] cannot serve on port ${opts.port}: ${(err as Error).message}`);
    }
  };
  let starting: Promise<void> = start();

  return {
    async publish(distDir) {
      replacePreviewDir(distDir, opts.previewDir);
      await starting;
      if (!server) {
        starting = start();
        await starting;
      }
    },
    port: () => server?.port ?? null,
    ready: () => starting,
    async stop() {
      stopped = true;
      await starting;
      const s = server;
      server = null;
      if (s) await s.close();
    },
  };
}
