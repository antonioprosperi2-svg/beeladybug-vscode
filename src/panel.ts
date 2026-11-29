import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';

const DEFAULT_TARGET = 'http://127.0.0.1:5500';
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

class InspectorPanel {
  private static current: InspectorPanel | undefined;

  private constructor(
    private readonly panel: vscode.WebviewPanel,
    private readonly extensionUri: vscode.Uri
  ) {
    this.panel.onDidDispose(() => {
      if (InspectorPanel.current === this) {
        InspectorPanel.current = undefined;
      }
    });
  }

  public static open(extensionUri: vscode.Uri, target: URL): void {
    const column = vscode.window.activeTextEditor
      ? vscode.ViewColumn.Beside
      : vscode.ViewColumn.One;

    if (InspectorPanel.current) {
      InspectorPanel.current.panel.reveal(column);
      InspectorPanel.current.render(target);
      return;
    }

    const mediaRoot = vscode.Uri.joinPath(extensionUri, 'media');
    const panel = vscode.window.createWebviewPanel(VIEW_TYPE, 'BeeLadybug', column, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [mediaRoot]
    });
    const view = new InspectorPanel(panel, extensionUri);
    InspectorPanel.current = view;
    view.render(target);
  }

  private render(target: URL): void {
    const nonce = randomBytes(16).toString('base64url');
    const scriptUri = this.panel.webview.asWebviewUri(
      vscode.Uri.joinPath(this.extensionUri, 'media', 'beeladybug.js')
    );
    const csp = [
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "object-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      'frame-src http://127.0.0.1:* http://localhost:*'
    ].join('; ');

    this.panel.webview.html = renderDocument({
      csp,
      nonce,
      frameSrc: target.href,
      scriptSrc: scriptUri.toString()
    });
  }
}

async function requestTargetUrl(): Promise<URL | undefined> {
  const entered = await vscode.window.showInputBox({
    title: 'BeeLadybug',
    prompt: 'URL of the page to inspect',
    value: DEFAULT_TARGET,
    ignoreFocusOut: true,
    validateInput(value: string): string | undefined {
      return parseHttpUrl(value.trim()) ? undefined : 'Enter an absolute http or https URL.';
    }
  });
  if (!entered) {
    return undefined;
  }
  return parseHttpUrl(entered.trim());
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

function renderDocument(input: {
  csp: string;
  nonce: string;
  frameSrc: string;
  scriptSrc: string;
}): string {
  const csp = escapeHtml(input.csp);
  const nonce = escapeHtml(input.nonce);
  const frameSrc = escapeHtml(input.frameSrc);
  const scriptSrc = escapeHtml(input.scriptSrc);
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
    `<iframe id="beeladybug-target" title="Inspected page" src="${frameSrc}" referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"></iframe>`,
    `<script nonce="${nonce}" src="${scriptSrc}"></script>`,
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
