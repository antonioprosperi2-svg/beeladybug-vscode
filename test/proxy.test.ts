import { createServer, get, type IncomingMessage, type Server } from 'node:http';
import { gzipSync } from 'node:zlib';
import * as assert from 'node:assert/strict';
import { startInspectorProxy } from '../src/proxy';

const SCRIPT_TAG = '<script src="/__beeladybug/beeladybug.js"></script>';

suite('BeeLadybug proxy', () => {
  test('injects the inspector into HTML only and serves the bundle', async () => {
    const bundle = Buffer.from('window.__beeladybug = true;\n');
    let targetPort = 0;
    const target = createServer((req, res) => {
      const url = req.url ?? '/';
      if (url === '/go') {
        res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/next`, 'x-frame-options': 'DENY' });
        res.end();
        return;
      }
      if (url === '/style.css') {
        res.writeHead(200, { 'content-type': 'text/css' });
        res.end('body{} /* </body> */');
        return;
      }
      if (url === '/gzip') {
        const html = Buffer.from('<html><body><p>Zip</p></body></html>');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' });
        res.end(gzipSync(html));
        return;
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': "frame-ancestors 'none'; default-src 'self'",
        'x-frame-options': 'DENY'
      });
      res.end('<!DOCTYPE html><html><body><p>Hi</p></BODY></html>');
    });

    targetPort = await listen(target);
    const proxy = await startInspectorProxy(new URL(`http://127.0.0.1:${targetPort}/`), bundle);
    try {
      const page = await request(`http://127.0.0.1:${proxy.port}/`);
      assert.equal(page.status, 200);
      assert.equal(page.body.toString('utf8').includes(`${SCRIPT_TAG}</BODY>`), true);
      assert.equal(page.headers['x-frame-options'], undefined);
      assert.equal(page.headers['content-security-policy'], "default-src 'self'");

      const css = await request(`http://127.0.0.1:${proxy.port}/style.css`);
      assert.equal(css.body.toString('utf8'), 'body{} /* </body> */');

      const zipped = await request(`http://127.0.0.1:${proxy.port}/gzip`);
      assert.equal(zipped.headers['content-encoding'], undefined);
      assert.equal(zipped.body.toString('utf8').includes(`${SCRIPT_TAG}</body>`), true);

      const redirect = await request(`http://127.0.0.1:${proxy.port}/go`);
      assert.equal(redirect.status, 302);
      assert.equal(redirect.headers.location, `http://127.0.0.1:${proxy.port}/next`);

      const script = await request(`http://127.0.0.1:${proxy.port}/__beeladybug/beeladybug.js`);
      assert.equal(script.status, 200);
      assert.equal(script.body.equals(bundle), true);
      assert.match(String(script.headers['content-type']), /javascript/);
    } finally {
      await proxy.close();
      await closeServer(target);
    }
  });

  test('stops accepting connections when the proxy closes', async () => {
    const target = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
    const targetPort = await listen(target);
    const proxy = await startInspectorProxy(new URL(`http://127.0.0.1:${targetPort}/`), Buffer.from('bundle'));
    const port = proxy.port;
    await proxy.close();
    await closeServer(target);
    await assert.rejects(request(`http://127.0.0.1:${port}/`));
  });
});

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('Test server did not bind to a TCP port.'));
        return;
      }
      resolve(address.port);
    });
  });
}

function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

function request(url: string): Promise<{ status: number; headers: IncomingMessage['headers']; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = get(url, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          headers: res.headers,
          body: Buffer.concat(chunks)
        });
      });
    });
    req.on('error', reject);
  });
}
