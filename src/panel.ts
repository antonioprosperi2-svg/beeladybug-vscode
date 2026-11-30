import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { startInspectorProxy, type InspectorProxy } from './proxy';

const TARGET_SETTING = 'targetUrl';
const VIEW_TYPE = 'beeladybug.inspector';

let promptBusy = false;

export async function openInspector(extensionUri: vscode.Uri): Promise<void> {
  if (promptBusy) {
    return;
  }
  promptBusy = true;
  try {
    const target = await requestTargetUrl();
    if (!target) {
      return;
    }
    InspectorPanel.open(extensionUri, target);
  } finally {
    promptBusy = false;
  }
}

export async function openCurrentFile(extensionUri: vscode.Uri): Promise<void> {
  if (promptBusy) {
    return;
  }
  promptBusy = true;
  try {
    const relative = currentHtmlRelative();
    if (!relative) {
      await vscode.window.showInformationMessage('Open an HTML file to inspect it with BeeLadybug.');
      return;
    }
    const configured = readConfiguredTarget();
    const found = await firstReachable(configured);
    if (!found) {
      await vscode.window.showErrorMessage('BeeLadybug could not connect to the page URL.');
      return;
    }
    const target = urlWithRelativePath(found.origin, relative);
    await saveTargetUrl(target);
    InspectorPanel.open(extensionUri, target);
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

function readConfiguredTarget(): URL | undefined {
  const value = vscode.workspace.getConfiguration('beeladybug').get<string>(TARGET_SETTING);
  if (typeof value !== 'string' || value.trim() === '') {
    return undefined;
  }
  return parseHttpUrl(value.trim());
}

async function saveTargetUrl(target: URL): Promise<void> {
  await vscode.workspace
    .getConfiguration('beeladybug')
    .update(TARGET_SETTING, target.href, vscode.ConfigurationTarget.Global);
}

function canConnect(target: URL): Promise<boolean> {
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve) => {
    const req = send(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port === '' ? undefined : target.port,
        method: 'GET',
        path: `${target.pathname}${target.search}`,
        timeout: 3000
      },
      (response) => {
        response.resume();
        resolve(true);
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
    req.end();
  });
}

function isLocalHost(hostname: string): boolean {
  return hostname === '127.0.0.1' || hostname === 'localhost';
}

function candidateUrls(start: URL): URL[] {
  const urls = [start];
  const port = Number(start.port);
  if (!isLocalHost(start.hostname) || !Number.isInteger(port) || port <= 0) {
    return urls;
  }
  const last = Math.min(port + 15, 65535);
  for (let next = port + 1; next <= last; next++) {
    const url = new URL(start.href);
    url.port = String(next);
    urls.push(url);
  }
  return urls;
}

async function firstReachable(start: URL | undefined): Promise<URL | undefined> {
  if (!start) {
    return undefined;
  }
  for (const candidate of candidateUrls(start)) {
    if (await canConnect(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function rememberTarget(previous: URL | undefined, chosen: URL): Promise<void> {
  if (!previous || previous.href !== chosen.href) {
    await saveTargetUrl(chosen);
  }
}

function currentHtmlRelative(): string | undefined {
  const uri = vscode.window.activeTextEditor?.document.uri;
  if (!uri) {
    return undefined;
  }
  const lower = uri.path.toLowerCase();
  if (!lower.endsWith('.html') && !lower.endsWith('.htm')) {
    return undefined;
  }
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder) {
    return undefined;
  }
  const relative = vscode.workspace.asRelativePath(uri, false);
  if (!relative || relative === uri.fsPath) {
    return undefined;
  }
  return relative;
}

function urlWithRelativePath(origin: string, relative: string): URL {
  const segments = relative.split(/[/\\]/).filter((segment) => segment.length > 0);
  const path = segments.map((segment) => encodeURI(segment)).join('/');
  return new URL(`${origin}/${path}`);
}

function readStart(target: URL): Promise<string | undefined> {
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve) => {
    const req = send(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port === '' ? undefined : target.port,
        method: 'GET',
        path: `${target.pathname}${target.search}`,
        timeout: 3000
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        const finish = (value: string | undefined): void => {
          if (settled) {
            return;
          }
          settled = true;
          resolve(value);
        };
        response.on('data', (chunk: Buffer | string) => {
          const data = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
          size += data.length;
          chunks.push(data);
          if (size >= 32768) {
            response.destroy();
            finish(Buffer.concat(chunks).toString('utf8'));
          }
        });
        response.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
        response.on('error', () => finish(undefined));
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve(undefined);
    });
    req.on('error', () => resolve(undefined));
    req.end();
  });
}

async function isDirectoryListing(target: URL): Promise<boolean> {
  const body = await readStart(target);
  return typeof body === 'string' && body.includes('listing directory');
}

async function pickHtmlPage(originUrl: URL): Promise<URL | undefined> {
  const files = await vscode.workspace.findFiles('**/*.html', '**/node_modules/**');
  const items: vscode.QuickPickItem[] = [];
  for (const file of files) {
    const relative = workspaceRelativePath(file);
    if (relative) {
      items.push({ label: relative });
    }
  }
  items.sort((left, right) => left.label.localeCompare(right.label));
  if (items.length === 0) {
    await vscode.window.showErrorMessage('BeeLadybug found no HTML files in the workspace.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(items, {
    title: 'BeeLadybug',
    placeHolder: 'Choose an HTML page to inspect'
  });
  if (!picked) {
    return undefined;
  }
  const target = urlWithRelativePath(originUrl.origin, picked.label);
  await saveTargetUrl(target);
  return target;
}

function workspaceRelativePath(uri: vscode.Uri): string | undefined {
  const folder = vscode.workspace.getWorkspaceFolder(uri);
  if (!folder) {
    return undefined;
  }
  const relative = vscode.workspace.asRelativePath(uri, false);
  if (!relative || relative === uri.fsPath) {
    return undefined;
  }
  return relative.split(/[/\\]/).filter((segment) => segment.length > 0).join('/');
}

async function acceptOrPick(previous: URL | undefined, reachable: URL): Promise<URL | undefined> {
  await rememberTarget(previous, reachable);
  if (!(await isDirectoryListing(reachable))) {
    return reachable;
  }
  return pickHtmlPage(reachable);
}

async function requestTargetUrl(): Promise<URL | undefined> {
  const configured = readConfiguredTarget();
  const found = await firstReachable(configured);
  if (found) {
    return acceptOrPick(configured, found);
  }
  let suggested = configured;
  for (;;) {
    const entered = await vscode.window.showInputBox({
      title: 'BeeLadybug',
      prompt: 'Could not connect. Enter the URL of the page to inspect.',
      value: suggested?.href ?? '',
      ignoreFocusOut: true,
      validateInput(value: string): string | undefined {
        return parseHttpUrl(value.trim()) ? undefined : 'Enter an absolute http or https URL.';
      }
    });
    if (entered === undefined) {
      return undefined;
    }
    const parsed = parseHttpUrl(entered.trim());
    if (!parsed) {
      return undefined;
    }
    const reachable = await firstReachable(parsed);
    if (reachable) {
      return acceptOrPick(parsed, reachable);
    }
    suggested = parsed;
  }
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
