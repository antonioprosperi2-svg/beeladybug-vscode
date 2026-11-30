import { request as httpRequest, createServer, type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { brotliDecompressSync, gunzipSync, inflateRawSync, inflateSync } from 'node:zlib';

const SCRIPT_PATH = '/__beeladybug/beeladybug.js';
const SCRIPT_TAG = '<script src="/__beeladybug/beeladybug.js"></script>';
const BODY_OPEN = Buffer.from('</body');
const MAX_BODY = 16 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 20_000;

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade'
]);

export interface InspectorProxy {
  readonly origin: string;
  readonly port: number;
  close(): Promise<void>;
}

export function startInspectorProxy(target: URL, bundle: Buffer): Promise<InspectorProxy> {
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error('Proxy target must be an http or https URL.');
  }
  const targetOrigin = target.origin;
  let proxyOrigin = '';
  const server = createServer((req, res) => {
    void handle(req, res, targetOrigin, proxyOrigin, bundle).catch((error: unknown) => {
      if (res.headersSent) {
        if (!res.writableEnded) {
          res.end();
        }
        return;
      }
      const message = error instanceof Error ? error.message : 'Proxy request failed.';
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(message);
    });
  });

  return new Promise((resolve, reject) => {
    const onListenError = (error: Error): void => {
      reject(error);
    };
    server.once('error', onListenError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onListenError);
      server.on('error', (error) => {
        console.error('[BeeLadybug] proxy', error);
      });
      const address = server.address();
      if (address === null || typeof address === 'string') {
        server.close();
        reject(new Error('Proxy did not bind to a TCP port.'));
        return;
      }
      proxyOrigin = `http://127.0.0.1:${address.port}`;
      let closing: Promise<void> | undefined;
      resolve({
        origin: proxyOrigin,
        port: address.port,
        close() {
          if (!closing) {
            closing = new Promise((done) => {
              server.close(() => done());
              server.closeAllConnections();
            });
          }
          return closing;
        }
      });
    });
  });
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  targetOrigin: string,
  proxyOrigin: string,
  bundle: Buffer
): Promise<void> {
  const rawUrl = req.url ?? '/';
  if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('The proxy only accepts path requests.');
    return;
  }
  const incoming = new URL(rawUrl, 'http://127.0.0.1');
  if (incoming.pathname === SCRIPT_PATH) {
    serveBundle(req, res, bundle);
    return;
  }
  const destination = new URL(targetOrigin);
  destination.pathname = incoming.pathname;
  destination.search = incoming.search;
  const body = await readLimited(req, MAX_BODY);
  const upstream = await forward(destination, req, body);
  await deliver(req, res, upstream, targetOrigin, proxyOrigin);
}

function serveBundle(req: IncomingMessage, res: ServerResponse, bundle: Buffer): void {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
    res.end('Method not allowed.');
    return;
  }
  res.writeHead(200, {
    'content-type': 'text/javascript; charset=utf-8',
    'content-length': String(bundle.length),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  });
  res.end(req.method === 'HEAD' ? undefined : bundle);
}

function forward(destination: URL, req: IncomingMessage, body: Buffer): Promise<IncomingMessage> {
  const headers = headersFrom(req.headers, ['host', 'content-length']);
  headers.host = destination.host;
  headers['accept-encoding'] = 'gzip, deflate, br';
  if (body.length > 0) {
    headers['content-length'] = String(body.length);
  }
  const isHttps = destination.protocol === 'https:';
  return new Promise((resolve, reject) => {
    const options = {
      protocol: destination.protocol,
      hostname: destination.hostname,
      port: destination.port === '' ? undefined : destination.port,
      method: req.method,
      path: `${destination.pathname}${destination.search}`,
      headers
    };
    const onResponse = (response: IncomingMessage): void => {
      upstream.setTimeout(0);
      resolve(response);
    };
    const upstream = isHttps ? httpsRequest(options, onResponse) : httpRequest(options, onResponse);
    upstream.setTimeout(UPSTREAM_TIMEOUT_MS, () => {
      upstream.destroy(new Error('Upstream timed out.'));
    });
    upstream.on('error', reject);
    upstream.end(body.length > 0 ? body : undefined);
  });
}

async function deliver(
  req: IncomingMessage,
  res: ServerResponse,
  upstream: IncomingMessage,
  targetOrigin: string,
  proxyOrigin: string
): Promise<void> {
  const status = upstream.statusCode ?? 502;
  const headers = headersFrom(upstream.headers);
  rewriteLocation(headers, targetOrigin, proxyOrigin);
  allowFraming(headers);
  const html = isHtml(firstHeader(upstream.headers['content-type']));
  const redirect = status >= 300 && status < 400;
  const hasBody = req.method !== 'HEAD' && status !== 204 && status !== 304 && !redirect;
  if (!html || !hasBody) {
    res.writeHead(status, headers);
    upstream.on('error', () => {
      if (!res.writableEnded) {
        res.end();
      }
    });
    upstream.pipe(res);
    return;
  }

  const raw = await readLimited(upstream, MAX_BODY);
  const decoded = decodeBody(raw, firstHeader(upstream.headers['content-encoding']));
  if (!decoded) {
    res.writeHead(status, headers);
    res.end(raw);
    return;
  }
  delete headers['content-encoding'];
  const body = injectInspectorScript(decoded);
  headers['content-length'] = String(body.length);
  res.writeHead(status, headers);
  res.end(body);
}

function injectInspectorScript(body: Buffer): Buffer {
  const at = findLastBodyClose(body);
  if (at < 0) {
    return Buffer.concat([body, Buffer.from(SCRIPT_TAG)]);
  }
  return Buffer.concat([body.subarray(0, at), Buffer.from(SCRIPT_TAG), body.subarray(at)]);
}

function findLastBodyClose(body: Buffer): number {
  const folded = Buffer.from(body);
  for (let i = 0; i < folded.length; i++) {
    const code = folded[i] ?? 0;
    if (code >= 65 && code <= 90) {
      folded[i] = code + 32;
    }
  }
  let last = -1;
  let from = 0;
  while (from < folded.length) {
    const at = folded.indexOf(BODY_OPEN, from);
    if (at < 0) {
      break;
    }
    let cursor = at + BODY_OPEN.length;
    while (cursor < body.length && isHtmlSpace(body[cursor])) {
      cursor += 1;
    }
    if (body[cursor] === 62) {
      last = at;
    }
    from = at + 1;
  }
  return last;
}

function isHtmlSpace(code: number | undefined): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function decodeBody(body: Buffer, encoding: string | undefined): Buffer | undefined {
  const kind = (encoding ?? '').trim().toLowerCase();
  if (kind === '' || kind === 'identity') {
    return body;
  }
  if (kind === 'gzip' || kind === 'x-gzip') {
    return gunzipSync(body);
  }
  if (kind === 'br') {
    return brotliDecompressSync(body);
  }
  if (kind === 'deflate') {
    try {
      return inflateSync(body);
    } catch {
      return inflateRawSync(body);
    }
  }
  return undefined;
}

function isHtml(contentType: string | undefined): boolean {
  if (!contentType) {
    return false;
  }
  return /^text\/html(?:\s*;|$)/i.test(contentType.trim());
}

function headersFrom(source: IncomingMessage['headers'], extraDrop: readonly string[] = []): OutgoingHttpHeaders {
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(source)) {
    if (value === undefined || HOP_BY_HOP.has(name) || extraDrop.includes(name)) {
      continue;
    }
    headers[name] = value;
  }
  return headers;
}

function rewriteLocation(headers: OutgoingHttpHeaders, targetOrigin: string, proxyOrigin: string): void {
  const value = headers.location;
  if (typeof value !== 'string') {
    return;
  }
  headers.location = mapLocation(value, targetOrigin, proxyOrigin);
}

function mapLocation(value: string, targetOrigin: string, proxyOrigin: string): string {
  if (value === targetOrigin || value.startsWith(`${targetOrigin}/`) || value.startsWith(`${targetOrigin}?`)) {
    return proxyOrigin + value.slice(targetOrigin.length);
  }
  return value;
}

function allowFraming(headers: OutgoingHttpHeaders): void {
  delete headers['x-frame-options'];
  for (const name of ['content-security-policy', 'content-security-policy-report-only']) {
    const value = headers[name];
    if (typeof value === 'string') {
      const stripped = stripFrameAncestors(value);
      if (stripped === '') {
        delete headers[name];
      } else {
        headers[name] = stripped;
      }
    } else if (Array.isArray(value)) {
      const stripped = value.map((item) => stripFrameAncestors(String(item))).filter((item) => item !== '');
      if (stripped.length === 0) {
        delete headers[name];
      } else {
        headers[name] = stripped;
      }
    }
  }
}

function stripFrameAncestors(policy: string): string {
  return policy
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^frame-ancestors\b/i.test(part))
    .join('; ');
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

function readLimited(stream: IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const onData = (chunk: Buffer | string): void => {
      const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
      size += data.length;
      if (size > limit) {
        cleanup();
        stream.destroy();
        reject(new Error('Upstream response is too large.'));
        return;
      }
      chunks.push(data);
    };
    const onEnd = (): void => {
      cleanup();
      resolve(Buffer.concat(chunks));
    };
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const cleanup = (): void => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
    };
    stream.on('data', onData);
    stream.on('end', onEnd);
    stream.on('error', onError);
  });
}
