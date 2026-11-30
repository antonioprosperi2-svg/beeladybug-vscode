import * as vscode from 'vscode';
import { openInspector } from './panel';

export function activate(context: vscode.ExtensionContext): void {
  const open = vscode.commands.registerCommand('beeladybug.openInspector', () => {
    return openInspector(context);
  });
  context.subscriptions.push(open);
}

export function deactivate(): void {
  return undefined;
}
