import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, screen, session, shell, Tray } from 'electron';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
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
let mini;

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

const background = () => (nativeTheme.shouldUseDarkColors ? '#121820' : '#e9ebe4'); // the library's, so the first frame doesn't flash
const webPreferences = { preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true };
let cookie;
/** The app's windows sign in to their node with this cookie. */
const signedIn = () =>
  (cookie ??= session.defaultSession.cookies.set({ url: origin(), name: 'shelf_token', value: localToken, httpOnly: true, sameSite: 'strict' }));
/** Load a page of this device's library (`hash` is a route such as #/read/<id>). */
const load = (w, hash = '') => void signedIn().then(() => w.loadURL(`${origin()}/${hash}`)).catch(() => {});

/** Opens the main window, optionally at a route of the library. */
function openWindow(hash) {
  if (process.platform === 'darwin') {
    app.dock?.show();
    app.focus({ steal: true }); // coming from the mini reader, which never activates the app
  }
  if (win) {
    win.show();
    win.focus();
    if (typeof hash === 'string') load(win, hash); // once shown: books lay out wrong in hidden windows
    return;
  }
  win = new BrowserWindow({ width: 1200, height: 820, title: 'ShelfSync', backgroundColor: background(), webPreferences });
  load(win, typeof hash === 'string' ? hash : '');
  guard(win);
  // Closing the window keeps the node running so other devices can still read from this one.
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      hideWindow();
    }
  });
  win.on('closed', () => (win = undefined));
}

function hideWindow() {
  win?.hide();
  if (process.platform === 'darwin') app.dock?.hide();
}

/** A window only ever shows this device's library; other links open in the real browser. */
function guard(w) {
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
  w.webContents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: 'deny' };
  });
  w.webContents.on('will-navigate', (e, url) => {
    if (new URL(url).origin === origin()) return;
    e.preventDefault();
    openOutside(url);
  });
  w.webContents.on('will-redirect', (e, url) => {
    if (new URL(url).origin !== origin()) e.preventDefault();
  });
}

// ---- mini reader ----------------------------------------------------------------------
// A small always-on-top window docked in a bottom corner of the screen, above the Dock or
// taskbar. It scrolls in place without taking focus from the app you're working in; ⤢ opens
// the same spot in the main window. Drag it to the other side and it snaps to that corner.

const MINI_GAP = 12;
const miniFile = () => join(app.getPath('userData'), 'mini.json');
const miniPrefs = { corner: 'bottom-right', width: 380, height: 280, displayId: undefined };
function loadMiniPrefs() {
  try {
    const p = JSON.parse(readFileSync(miniFile(), 'utf8'));
    if (p.corner === 'bottom-left' || p.corner === 'bottom-right') miniPrefs.corner = p.corner;
    if (Number.isFinite(p.width)) miniPrefs.width = p.width;
    if (Number.isFinite(p.height)) miniPrefs.height = p.height;
    if (Number.isFinite(p.displayId)) miniPrefs.displayId = p.displayId;
  } catch {
    /* first run */
  }
}
const saveMiniPrefs = () => {
  try {
    writeFileSync(miniFile(), JSON.stringify(miniPrefs));
  } catch {
    /* not worth failing over */
  }
};

/** Where the mini reader belongs: its corner of the work area (the screen minus Dock and menu bar or taskbar). */
function miniBounds() {
  const display = screen.getAllDisplays().find((d) => d.id === miniPrefs.displayId) ?? screen.getPrimaryDisplay();
  const wa = display.workArea;
  const width = Math.round(Math.min(miniPrefs.width, wa.width - 2 * MINI_GAP));
  const height = Math.round(Math.min(miniPrefs.height, wa.height - 2 * MINI_GAP));
  const x = miniPrefs.corner === 'bottom-left' ? wa.x + MINI_GAP : wa.x + wa.width - width - MINI_GAP;
  return { x: Math.round(x), y: Math.round(wa.y + wa.height - height - MINI_GAP), width, height };
}
const placeMini = () => mini?.setBounds(miniBounds());

function createMini() {
  mini = new BrowserWindow({
    ...miniBounds(),
    minWidth: 260,
    minHeight: 150,
    title: 'ShelfSync mini reader',
    show: false,
    frame: false,
    // macOS: a non-activating panel, so scrolling or clicking it leaves your other app in front
    ...(process.platform === 'darwin' ? { type: 'panel' } : {}),
    alwaysOnTop: true,
    skipTaskbar: true,
    hiddenInMissionControl: true,
    acceptFirstMouse: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    backgroundColor: background(),
    webPreferences,
  });
  mini.setAlwaysOnTop(true, 'floating');
  mini.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  guard(mini);
  // Dropped after a drag: snap to the nearer bottom corner of the screen it's on.
  mini.on('moved', () => {
    const b = mini.getBounds();
    const d = screen.getDisplayMatching(b);
    miniPrefs.displayId = d.id;
    miniPrefs.corner = b.x + b.width / 2 < d.workArea.x + d.workArea.width / 2 ? 'bottom-left' : 'bottom-right';
    saveMiniPrefs();
    placeMini();
    refreshTray();
  });
  mini.on('resized', () => {
    const b = mini.getBounds();
    miniPrefs.width = b.width;
    miniPrefs.height = b.height;
    saveMiniPrefs();
    placeMini(); // keep it tucked into its corner
  });
  mini.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      mini.hide();
    }
  });
  mini.on('show', refreshTray);
  mini.on('hide', refreshTray);
  mini.on('closed', () => (mini = undefined));
}

/** Show the mini reader at a route: #/mini for the book read last, #/mini/<id> for one book. */
function showMini(hash = `#/mini?n=${Date.now()}`) {
  if (!mini) createMini();
  placeMini();
  mini.showInactive();
  // after showing: a book laid out in a hidden window opens at the wrong spot
  setTimeout(() => mini && load(mini, hash), 50);
}

function setCorner(corner) {
  miniPrefs.corner = corner;
  saveMiniPrefs();
  placeMini();
  refreshTray();
}

function trayMenu() {
  return Menu.buildFromTemplate([
    { label: `ShelfSync on port ${node.port}`, enabled: false },
    { label: 'Open library', click: () => openWindow() },
    { label: 'Mini reader', type: 'checkbox', checked: !!mini?.isVisible(), click: () => (mini?.isVisible() ? mini.hide() : showMini()) },
    {
      label: 'Mini reader corner',
      submenu: [
        { label: 'Bottom left', type: 'radio', checked: miniPrefs.corner === 'bottom-left', click: () => setCorner('bottom-left') },
        { label: 'Bottom right', type: 'radio', checked: miniPrefs.corner === 'bottom-right', click: () => setCorner('bottom-right') },
      ],
    },
    // a one-time link that signs that browser in (nothing on this Mac is trusted by default)
    { label: 'Open in browser', click: () => shell.openExternal(node.loginLink()) },
    { type: 'separator' },
    { label: 'Quit (stop sharing)', click: () => app.quit() },
  ]);
}
const refreshTray = () => tray?.setContextMenu(trayMenu());

function makeTray() {
  const icon = nativeImage.createFromPath(join(here, 'assets/trayTemplate.png'));
  icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip('ShelfSync: sharing books on this network');
  refreshTray();
  tray.on('click', () => openWindow());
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

// The mini reader hands a book to the main window and back (`loc` is the reading position).
ipcMain.on('shelf:mini', (e, msg) => {
  const fromMain = !!win && e.sender === win.webContents;
  const fromMini = !!mini && e.sender === mini.webContents;
  if ((!fromMain && !fromMini) || new URL(e.senderFrame?.url ?? 'about:blank').origin !== origin()) return;
  const id = typeof msg?.bookId === 'string' && /^[\w-]{1,128}$/.test(msg.bookId) ? msg.bookId : undefined;
  const loc = typeof msg?.loc === 'string' && /^[\w-]{1,4096}$/.test(msg.loc) ? msg.loc : undefined;
  // n= makes every hand-over a new route, so the reader reopens even at the same book
  const query = `?${loc ? `loc=${loc}&` : ''}n=${Date.now()}`;
  if (msg?.action === 'show') {
    showMini(`#/mini${id ? `/${id}` : ''}${query}`);
    if (fromMain) hideWindow();
  } else if (msg?.action === 'expand') {
    mini?.hide();
    openWindow(id ? `#/read/${id}${query}` : '#/');
  } else if (msg?.action === 'hide') mini?.hide();
});

app.on('second-instance', () => openWindow());
app.on('activate', () => openWindow());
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
    loadMiniPrefs();
    // Dock shown or hidden, a screen plugged in or out: stay in the corner.
    for (const ev of ['display-metrics-changed', 'display-added', 'display-removed']) screen.on(ev, placeMini);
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
