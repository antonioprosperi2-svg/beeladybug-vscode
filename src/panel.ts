import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { startInspectorProxy, type InspectorProxy } from './proxy';

const VIEW_TYPE = 'beeladybug.inspector';
const LAST_INPUT_KEY = 'beeladybug.lastInput';
const PAGE_PORTS = [5500, 5501, 5502, 5503, 5504, 5505, 5506, 5507, 5508, 5509, 5510, 3000, 5173, 8000, 8080];

let promptBusy = false;

export async function openInspector(context: vscode.ExtensionContext): Promise<void> {
  if (promptBusy) {
    return;
  }
  promptBusy = true;
  try {
    const target = await requestTargetUrl(context);
    if (!target) {
      return;
    }
    InspectorPanel.open(context.extensionUri, target);
  } catch (error) {
    await report(errorText(error));
  } finally {
    promptBusy = false;
  }
}

class InspectorPanel {
  private static current: InspectorPanel | undefined;

  private proxy: InspectorProxy | undefined;
  private disposed = false;
  private generation = 0;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri
  ) {
    this.panel.onDidDispose(() => {
      this.disposed = true;
      this.generation += 1;
      const running = this.proxy;
      this.proxy = undefined;
      if (InspectorPanel.current === this) {
        InspectorPanel.current = undefined;
      }
      void running?.close();
    });
  }

  public static open(extensionUri: vscode.Uri, target: URL): void {
    const column = vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.One;

    if (InspectorPanel.current) {
      InspectorPanel.current.panel.reveal(column);
      void InspectorPanel.current.show(target);
      return;
    }

    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'BeeLadybug', column, {
      enableScripts: true,
      retainContextWhenHidden: true
    });
    const view = new InspectorPanel(panel, extensionUri);
    InspectorPanel.current = view;
    void view.show(target);
  }

  private async show(target: URL): Promise<void> {
    const generation = ++this.generation;
    let next: InspectorProxy;
    try {
      const bundle = await readFile(join(this.extensionUri.fsPath, 'media', 'beeladybug.js'));
      next = await startInspectorProxy(target, bundle);
    } catch (error) {
      if (!this.disposed && generation === this.generation) {
        const message = error instanceof Error ? error.message : String(error);
        await vscode.window.showErrorMessage(`BeeLadybug could not start the local proxy. ${message}`);
      }
      return;
    }
    if (this.disposed || generation !== this.generation) {
      await next.close();
      return;
    }
    const previous = this.proxy;
    this.proxy = next;
    this.render(target, next.origin);
    await previous?.close();
  }

  private render(target: URL, proxyOrigin: string): void {
    const nonce = randomBytes(16).toString('base64url');
    const csp = [
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "object-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      `frame-src ${proxyOrigin}`
    ].join('; ');

    this.panel.webview.html = renderDocument({
      csp,
      nonce,
      frameSrc: frameUrl(proxyOrigin, target)
    });
  }
}

function frameUrl(proxyOrigin: string, target: URL): string {
  const framed = new URL(proxyOrigin);
  framed.pathname = target.pathname;
  framed.search = target.search;
  framed.hash = target.hash;
  return framed.href;
}

async function requestTargetUrl(context: vscode.ExtensionContext): Promise<URL | undefined> {
  const stored = context.globalState.get<string>(LAST_INPUT_KEY);
  let draft = typeof stored === 'string' ? stored : '';
  for (;;) {
    const entered = await vscode.window.showInputBox({
      title: 'BeeLadybug',
      prompt: 'URL, port, host:port, or page path',
      value: draft,
      ignoreFocusOut: true
    });
    if (entered === undefined) {
      return undefined;
    }
    const text = entered.trim();
    if (text === '') {
      continue;
    }
    draft = text;
    try {
      await context.globalState.update(LAST_INPUT_KEY, text);
    } catch (error) {
      await report(errorText(error));
    }
    try {
      const target = await resolveInput(text);
      if (!target) {
        await report(`Pagina non trovata: ${text}`);
        continue;
      }
      return target;
    } catch (error) {
      await report(errorText(error));
    }
  }
}

async function resolveInput(text: string): Promise<URL | undefined> {
  if (text.startsWith('http://') || text.startsWith('https://')) {
    return requireUrl(text);
  }
  if (/^\d+$/.test(text)) {
    return requireUrl(`http://127.0.0.1:${text}/`);
  }
  if (hasHostPort(text)) {
    return requireUrl(`http://${text}`);
  }
  return probePages(text);
}

function requireUrl(value: string): URL {
  const url = parseHttpUrl(value);
  if (!url) {
    throw new Error(`URL non valido: ${value}`);
  }
  return url;
}

function hasHostPort(text: string): boolean {
  return /(?:^|\/\/)(?:\[[^\]]+\]|[A-Za-z0-9.-]+):\d{1,5}(?=$|[/?#])/.test(text);
}

async function probePages(text: string): Promise<URL | undefined> {
  const relative = text.replace(/\\/g, '/').replace(/^\/+/, '');
  const urls: URL[] = [];
  for (const port of PAGE_PORTS) {
    const url = parseHttpUrl(`http://127.0.0.1:${port}/${relative}`);
    if (url) {
      urls.push(url);
    }
  }
  return firstStatus200(urls);
}

function firstStatus200(urls: URL[]): Promise<URL | undefined> {
  if (urls.length === 0) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    let pending = urls.length;
    let settled = false;
    const stops: Array<() => void> = [];
    const finish = (value: URL | undefined): void => {
      if (settled) {
        return;
      }
      settled = true;
      for (const stop of stops) {
        stop();
      }
      resolve(value);
    };
    for (const url of urls) {
      stops.push(
        watch(url, (found) => {
          finish(found);
        }, () => {
          pending -= 1;
          if (pending <= 0) {
            finish(undefined);
          }
        })
      );
    }
  });
}

function watch(url: URL, hit: (found: URL) => void, miss: () => void): () => void {
  let closed = false;
  const lose = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    miss();
  };
  const win = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    hit(url);
  };
  let req: ReturnType<typeof httpRequest>;
  try {
    req = requestFor(url)(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port === '' ? undefined : url.port,
        method: 'GET',
        path: `${url.pathname}${url.search}`,
        timeout: 500
      },
      (response) => {
        response.resume();
        if (response.statusCode === 200) {
          win();
        } else {
          lose();
        }
      }
    );
  } catch {
    lose();
    return () => undefined;
  }
  req.on('timeout', () => {
    req.destroy();
    lose();
  });
  req.on('error', () => {
    lose();
  });
  try {
    req.end();
  } catch {
    lose();
  }
  return () => {
    try {
      req.destroy();
    } catch {
      // The socket is already closed.
    }
  };
}

function requestFor(target: URL): typeof httpRequest {
  return target.protocol === 'https:' ? httpsRequest : httpRequest;
}

function parseHttpUrl(value: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return undefined;
  }
  if (url.username !== '' || url.password !== '') {
    return undefined;
  }
  if (url.host === '') {
    return undefined;
  }
  return url;
}

async function report(message: string): Promise<void> {
  try {
    await vscode.window.showErrorMessage(message);
  } catch {
    // Keep the input box available on the next turn.
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function renderDocument(input: { csp: string; nonce: string; frameSrc: string }): string {
  const csp = escapeHtml(input.csp);
  const nonce = escapeHtml(input.nonce);
  const frameSrc = escapeHtml(input.frameSrc);
  return [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="UTF-8">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    '<meta name="viewport" content="width=device-width, initial-scale=1.0">',
    '<title>BeeLadybug</title>',
    `<style nonce="${nonce}">`,
    'html, body { height: 100%; margin: 0; background: #101216; }',
    'iframe { display: block; border: 0; width: 100%; height: 100%; background: #ffffff; }',
    '</style>',
    '</head>',
    '<body>',
    `<iframe id="beeladybug-target" title="Inspected page" src="${frameSrc}" referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads"></iframe>`,
    '</body>',
    '</html>'
  ].join('\n');
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
