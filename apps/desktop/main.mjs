import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, session, shell, Tray } from 'electron';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
// Packaged: the bundled node is in resources/node. Dev: straight from the workspace build.
const nodeDir = app.isPackaged ? join(process.resourcesPath, 'node') : join(here, '../../packages/server/dist');
// No top-level await in this file: Electron holds back 'ready' until the entry module finishes evaluating.

if (!app.requestSingleInstanceLock()) app.quit();

// Log a stray background failure of the node instead of letting it go unseen.
process.on('unhandledRejection', (e) => console.error('ShelfSync: unhandled background error:', e));

let node;
let win;
// This window's key to its own node. A fresh one every launch, handed over as an httpOnly
// cookie: being on 127.0.0.1 alone grants nothing (other programs and web pages can do that).
const localToken = randomBytes(32).toString('hex');
const origin = () => `http://127.0.0.1:${node.port}`;
let tray;
let quitting = false;

async function startNode() {
  const { createNode, DEFAULT_PORT } = await import(pathToFileURL(join(nodeDir, 'node.mjs')).href);
  const opts = {
    dataDir: join(app.getPath('userData'), 'node'),
    uiDir: [join(nodeDir, 'ui'), join(here, '../../packages/ui/dist')].find((d) => existsSync(join(d, 'index.html'))),
    platform: process.platform,
    localToken,
  };
  try {
    node = await createNode({ ...opts, port: DEFAULT_PORT });
    await node.start();
  } catch (e) {
    if (e.code !== 'EADDRINUSE') throw e;
    // another copy or app owns 7878: any free port works, peers find us via mDNS
    node = await createNode({ ...opts, port: 0 });
    await node.start();
  }
}

function openWindow() {
  if (win) {
    win.show();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    width: 1200,
    height: 820,
    title: 'ShelfSync',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#121820' : '#e9ebe4', // the library's background, so the first frame doesn't flash
    webPreferences: { preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true },
  });
  void session.defaultSession.cookies
    .set({ url: origin(), name: 'shelf_token', value: localToken, httpOnly: true, sameSite: 'strict' })
    .then(() => win.loadURL(`${origin()}/`));
  // Links to other sites open in the real browser; only plain web links, never file:,
  // smb: or app-protocol URLs that could start other programs.
  const openOutside = (url) => {
    try {
      const u = new URL(url);
      if (u.protocol === 'http:' || u.protocol === 'https:') void shell.openExternal(u.href);
    } catch {
      /* not a URL */
    }
  };
  win.webContents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: 'deny' };
  });
  // The window only ever shows this device's library.
  win.webContents.on('will-navigate', (e, url) => {
    if (new URL(url).origin === origin()) return;
    e.preventDefault();
    openOutside(url);
  });
  win.webContents.on('will-redirect', (e, url) => {
    if (new URL(url).origin !== origin()) e.preventDefault();
  });
  // Closing the window keeps the node running so other devices can still read from this one.
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
      if (process.platform === 'darwin') app.dock?.hide();
    }
  });
  win.on('closed', () => (win = undefined));
  if (process.platform === 'darwin') app.dock?.show();
}

function makeTray() {
  const icon = nativeImage.createFromPath(join(here, 'assets/trayTemplate.png'));
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('ShelfSync: sharing books on this network');
  const menu = () =>
    Menu.buildFromTemplate([
      { label: `ShelfSync on port ${node.port}`, enabled: false },
      { label: 'Open library', click: openWindow },
      // a one-time link that signs that browser in (nothing on this Mac is trusted by default)
      { label: 'Open in browser', click: () => shell.openExternal(node.loginLink()) },
      { type: 'separator' },
      { label: 'Quit (stop sharing)', click: () => app.quit() },
    ]);
  tray.setContextMenu(menu());
  tray.on('click', openWindow);
}

ipcMain.handle('shelf:pick-folder', async (e) => {
  // only the library window may ask
  if (!win || e.sender !== win.webContents || new URL(e.senderFrame?.url ?? 'about:blank').origin !== origin()) return undefined;
  const res = await dialog.showOpenDialog(BrowserWindow.fromWebContents(e.sender), {
    title: 'Choose a folder with books',
    properties: ['openDirectory'],
  });
  return res.canceled ? undefined : res.filePaths[0];
});

app.on('second-instance', openWindow);
app.on('activate', openWindow);
app.on('window-all-closed', () => {
  /* keep serving from the tray */
});
app.on('before-quit', async (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  await node?.stop().catch(() => {});
  app.quit();
});

app
  .whenReady()
  .then(startNode)
  .then(() => {
    makeTray();
    openWindow();
    if (process.env.SHELF_SMOKE_TEST) {
      win.webContents.once('did-finish-load', async () => {
        const role = await win.webContents.executeJavaScript("fetch('/api/me').then(r => r.json()).then(j => j.role)").catch((e) => `error ${e}`);
        const outside = await fetch(`${origin()}/api/library`).then((r) => r.status);
        console.log(`SMOKE ok port=${node.port} title=${win.webContents.getTitle()} role=${role} unauthenticated=${outside}`);
        setTimeout(() => app.quit(), 1000);
      });
    }
  })
  .catch((e) => {
    dialog.showErrorBox('ShelfSync could not start', String(e?.stack ?? e));
    app.exit(1);
  });
