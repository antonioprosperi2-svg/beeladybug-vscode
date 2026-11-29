import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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
    const bundle = readFileSync(join(extension.extensionUri.fsPath, 'media', 'beeladybug.js'), 'utf8');
    assert.equal(bundle.includes('BEE_LADYBUG_VERSION'), true);
    assert.equal(bundle.includes('The BeeLadybug-universal bundle goes here'), false);
  });
});
