# BeeLadybug

BeeLadybug for VS Code opens an inspector panel. The command asks for a page URL (the default is `http://127.0.0.1:5500`), shows that page in an iframe, and loads `media/beeladybug.js` in the same webview.

`media/beeladybug.js` is a placeholder. Replace it with the BeeLadybug-universal bundle when you have one. The webview only loads scripts that carry the panel nonce, and `localResourceRoots` is limited to the `media/` folder. The framed page must allow being embedded.

## Run with F5

1. Open this folder in VS Code.
2. Install dependencies: `npm install`
3. Press **F5**. A new Extension Development Host window opens.
4. Open the Command Palette and run **BeeLadybug: Open Inspector**.
5. Confirm the URL, or type another `http` or `https` address.

F5 starts the `watch` compile task first, so TypeScript is rebuilt while the host is open.

## Scripts

| Script | What it does |
| --- | --- |
| `npm run compile` | Compile TypeScript into `out/` |
| `npm run watch` | Recompile on save |
| `npm run lint` | Lint `src` and `test` |
| `npm test` | Compile, then run the extension test |
| `npm run package` | Build a local VSIX with `@vscode/vsce` |

`npm run package` only writes a file on this machine. It does not publish the extension.
