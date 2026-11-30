import * as vscode from 'vscode';
import { openCurrentFile, openInspector } from './panel';

export function activate(context: vscode.ExtensionContext): void {
  const open = vscode.commands.registerCommand('beeladybug.openInspector', () => {
    return openInspector(context.extensionUri);
  });
  const openFile = vscode.commands.registerCommand('beeladybug.openCurrentFile', () => {
    return openCurrentFile(context.extensionUri);
  });
  context.subscriptions.push(open, openFile);
}

export function deactivate(): void {
  return undefined;
}
