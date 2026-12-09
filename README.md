# ShelfSync

ShelfSync is an e-book reader for your own devices. Books stay on the device they're stored on and are never uploaded to a cloud. While your devices are on the same Wi-Fi, any of them can read the books stored on the others. Reading progress syncs between all of them. A device that was away catches up as soon as it's back on the network.

Formats: **EPUB, PDF, CBZ/CBR comics, TXT, Markdown**.

## Features

- **Reading:**
  - EPUB in pages or as one scroll; PDF as single pages or continuous scroll; comics fit to page, width or height, with right-to-left (manga) order.
  - Search inside a book (`/`), with a jump to each match.
  - Read aloud from the current page, turning pages automatically. Browsers and desktop use the system voices; Android uses its text-to-speech engine.
  - Tap an EPUB image to zoom; pinch, double-tap or ctrl+scroll to zoom comics.
  - Configurable tap zones; tap the middle for full screen; keyboard shortcuts (`?` lists them).
- **Themes:**
  - Built in: Light, Sepia, Paper, Dark and Black (OLED).
  - Create your own themes (colours, font, line height, margins, paragraph spacing) with a live preview. They sync to every device; which theme a device uses stays per device. A device can follow the system's light/dark setting.
  - Upload your own fonts (TTF/OTF/WOFF/WOFF2). They sync and can be used in themes.
  - Library and settings follow the system, or are forced light or dark.
- **Highlights, notes and bookmarks:**
  - Select text to highlight it in one of 5 colours, add a note, or copy it. Tap a highlight to recolour or delete it. Works in EPUB, PDFs that contain text, TXT and Markdown; comics get bookmarks.
  - The **Highlights** page lists everything across books, with search and filters. Each entry links back to its exact place.
  - Export as Markdown, CSV, JSON, or an Obsidian zip (one note per book, with frontmatter and links back).
- **Library:**
  - Edit title, author and series, and set a custom cover. Edits sync; the file itself isn't touched.
  - Series are read from EPUB metadata (Calibre or EPUB 3). The Series view groups and orders them.
  - Status: Want to read, Reading, Finished (set automatically at the end of a book).
  - Shelves, multi-select, sort, and grid, list or series views.
  - **Settings → Your data:** export everything (progress, highlights, shelves, details, themes) to one JSON file, and import it again.
- **Mini reader (desktop):** keep reading in a small window docked in a bottom corner of the screen, above the Dock or taskbar. It stays on top and scrolls in place. On a Mac it doesn't take focus from the app you're working in. **⤢** opens the same spot in the main window, and **⧉** in the reader sends the book back to the corner. Drag the window to the other side and it snaps to that corner. The tray menu shows or hides it and picks the corner. It remembers its size and corner, and follows a Dock that's hidden or moved, or a screen that's added or removed.
- **Offline (desktop and Android apps):** keep a copy of a book from another device on this one (phone to computer or computer to phone), so you can read it after leaving the network. Use **⇩** in the reader, "Download for offline" in a book's details, or Select several books in the library. Downloads run in the background with progress shown, so a large book doesn't need the page kept open. Each copy is checked against the original. Progress made offline syncs when you're back. "Remove download" deletes the copy.
- **Installable web app** where the browser allows it (`localhost` or HTTPS). Plain `http://<ip>` addresses on a LAN can't use service workers, so there the site just works online.

## How it works

```
 Mac (desktop app)  ◄── mDNS + HTTP ──►  Android phone (app)
   node :7878                              node :7878 (embedded Node 18)
      ▲                                        ▲
      └── any browser on the Wi-Fi: http://<device-ip>:7878 ──┘
```

- **Every installed app runs a node.** A node is a small HTTP server that:
  - indexes the folders you pick on that device,
  - serves those books to your other devices,
  - stores reading progress.
- **The "website" is served by the nodes.** Open `http://<device-ip>:7878` in any browser on the same network. A browser can't host files, so it only reads.
- **Book identity:** SHA-256 of the file's size plus its first and last 64 KB. The same file copied to two devices is recognised as one book, and they share progress.
- **Remote books are streamed, not copied.** The reader asks its own node, which relays from the device holding the book. PDFs use HTTP Range requests, so only the pages you read are transferred. Comics are unpacked on the device that holds them, so only page images travel.
- **Sync model:**
  - Every change is an operation on one field of one entity, stamped with a hybrid logical clock (`packages/core/src/hlc.ts`). Entities are books (fields `progress`, `status`, `meta`, `annotation:<id>`) and the collections `@shelves`, `@themes` and `@fonts`. Deleting writes `null`.
  - Each field is last-writer-wins, so devices with wrong clocks still converge. Shelf membership is a separate field per book, so adding books to a shelf on two devices at once keeps both.
  - Fonts and custom covers are stored as content-addressed blobs (`dataDir/blobs`), fetched from whichever device has them.
  - When two nodes meet, they exchange version vectors and swap only the operations the other is missing (`packages/core/src/replica.ts`).
  - Changes also travel through intermediate devices: if A syncs with B and later B syncs with C, C gets A's progress.
  - While devices are online together, a page turn is pushed to the others immediately. An open reader then offers "Read further on Pixel 9 (62%) — Jump there".
- **Discovery:** mDNS (`_shelfsync._tcp`), remembered addresses, and a manual "add by address" option.
- **Security:**
  - Being on the same network, or on the same machine, doesn't grant access. Devices and browsers pair once with a 6-digit, single-use code from Settings (5 wrong guesses burn it).
  - **Devices** prove they're in the library by signing each request with the library key (HMAC with a timestamp and a one-time nonce), and the answering device proves it too. The key itself never crosses the network after pairing, so a device on the Wi-Fi that pretends to be one of yours learns nothing and is ignored.
  - **Browsers** get their own random key at pairing (an `httpOnly`, `SameSite=Strict` cookie), never the library key. Each one shows in **Settings → Browsers with access** and can be revoked. **Reset library key** cuts off every other device and browser at once, for a lost phone.
  - **This device's app** (the Electron window, the Android shell) gets a fresh private token at launch. Only the app can change book folders, the device name, joining a library and access. A browser on the computer itself signs in with the one-time link from the tray's "Open in browser", or the one the standalone server prints at start-up.
  - Book folders can't be the whole disk, a home folder, system folders or ShelfSync's own data.
  - Requests from outside the local network are refused. Carrier-grade NAT (`100.64.0.0/10`, e.g. Tailscale) counts as outside unless `SHELF_ALLOW_CGNAT=1`. Requests that name the device by an unknown host name (DNS rebinding) and cross-site requests that change something are refused. Extra host names go in `SHELF_HOSTS`.
  - Files from books and other devices are served with safe types only, `nosniff` and a sandboxing CSP. The app page has a strict CSP. Synced edits (ops) are validated, and malformed or oversized ones are ignored.
  - Local file paths never leave the device. The data folder is readable only by your user, and Android excludes it from cloud backup and device transfer.
  - **Limits:** traffic on the LAN is plain HTTP, so someone on your Wi-Fi who watches it can read the book files you open from another device and see the pairing code being used. They still can't sign requests or use your browsers' keys. Devices whose clocks differ by more than 24 hours can't sync until the clock is fixed.

## Layout

| Path | What |
|---|---|
| `packages/core` | Shared types, hybrid clock, replica / merge logic |
| `packages/server` | The node: Fastify API, library indexer, peers and sync, pairing |
| `packages/ui` | React UI: library, readers (epub.js, pdf.js, comics, text/Markdown), settings, pairing |
| `apps/desktop` | Electron app: embeds the node, tray icon, native folder picker |
| `apps/android` | Capacitor app: embeds the node via nodejs-mobile; Java plugin for the folder picker, all-files access, multicast lock and foreground service |
| `scripts/make-samples.py` | Generates sample books for trying things out |

## Develop

```bash
npm install
npm test                      # unit + multi-node integration tests
npm run build                 # UI + bundled node

# Standalone node (no Electron), serving the UI on :7878.
# It prints a one-time link that signs your browser in to manage it.
SHELF_FOLDERS=~/Books npm start

# UI with hot reload against a running node
npm run dev:server            # terminal 1 (SHELF_FOLDERS=... optional)
npm run dev:ui                # terminal 2 → http://localhost:5173
```

### Desktop app

```bash
cd apps/desktop
npm start            # builds UI + node, launches Electron
npm run dist         # installer via electron-builder
```

The tray menu's **Mini reader** item docks the book you read last in a corner of the screen (see Features).

Closing the window keeps the node running in the tray, so your other devices can still read this computer's books. Choose **Quit (stop sharing)** from the tray menu to stop it.

### Android app

Requires the Android SDK and **JDK 21**, because Capacitor 8 needs it. Android Studio's bundled JDK works:

```bash
cd apps/android
export JAVA_HOME="/Applications/Android Studio.app/Contents/jbr/Contents/Home"
npm run apk          # → android/app/build/outputs/apk/debug/app-debug.apk
```

On the phone, open **Settings → Choose folder…**. The first time, Android asks you to grant "All files access", which lets the app read books where they already are. While the app is sharing, a notification stays visible so other devices can keep reading from the phone.

`npm run sync` rebuilds `www/` and re-applies the native code in `native/` to the generated `android/` project. Run it after changing the UI, server or native code.

### Tester builds

```bash
cd apps/desktop && npx electron-builder --mac && npx electron-builder --win && npx electron-builder --linux --x64 --arm64
cd apps/android && npm run sync && (cd android && ./gradlew assembleRelease)
npm run release:site   # → release/site/: the download page, its fonts and every installer
```

Release APKs are signed with the key in `~/.shelfsync-release/` (or the properties file named by `SHELF_SIGNING`). Keep a backup of that folder: Android only installs an update signed with the same key. The download page's source is `site/index.html`; `release:site` fills in the file names and sizes.

## Pairing your devices

1. Install the app on the first device and add a book folder.
2. On a second device with the app: open **Settings → Join another device's library**, then enter the first device's address and the code shown on the first device under **Settings → Show pairing code**.
3. In a plain browser: open `http://<device-ip>:7878` and enter a code.

## Status and known limits

- **Verified:**
  - 43 automated tests, including a security regression test for each fixed finding, a 3-node partition/rejoin test, concurrent shelf edits, blob transfer with tamper rejection, backup import and offline copies.
  - Two real nodes over the LAN with mDNS.
  - All readers in Chrome.
  - The Electron app.
  - The Android APK on an emulator: the embedded node starts, indexes `/storage/emulated/0/Books`, serves comics, and the EPUB reader saves progress.
- **Not yet verified:**
  - A physical Android phone syncing with the desktop over real Wi-Fi. The emulator is behind NAT and can't be discovered by mDNS.
  - The Android device-name fix (phone model instead of "localhost").
  - CBR comics: no RAR sample was available.
- **Android:**
  - "All files access" (`MANAGE_EXTERNAL_STORAGE`) is fine for a personal or sideloaded app. The Play Store would require switching to the Storage Access Framework.
  - The debug APK is about 160 MB because it carries Node for 3 CPU architectures. Use ABI splits for release builds.
- **iOS:** not supported yet. iOS only lets an app serve files while it is in the foreground.
- **PDFs without text** (scans, or brochures exported with text as outlines) display fine, but can't be searched, highlighted or read aloud. ShelfSync has no OCR.
- **Read aloud on Android** and **Download for offline** are built but not yet checked on a device.
