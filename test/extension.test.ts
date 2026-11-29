import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';

suite('BeeLadybug extension', () => {
  test('beeladybug.openInspector is registered', async () => {
    const extension = vscode.extensions.all.find((item) => {
      return item.packageJSON.name === 'beeladybug-vscode';
    });
    assert.ok(extension, 'BeeLadybug extension is loaded in the test host');
    if (!extension.isActive) {
      await extension.activate();
    }
    const commands = await vscode.commands.getCommands(true);
    assert.ok(commands.includes('beeladybug.openInspector'));
  });
});
