// Entry point for the embedded Node 18 (nodejs-mobile via capacitor-nodejs).
// Sets up the environment, then starts the same node the desktop app runs.
// DATADIR is the app-private persistent folder provided by capacitor-nodejs.
process.env.SHELF_DATA = process.env.SHELF_DATA || process.env.DATADIR + '/shelfsync';
process.env.SHELF_PORT = process.env.SHELF_PORT || '7878';
process.env.SHELF_PLATFORM = 'android';
// os.hostname() is just "localhost" on Android; name the device after the phone model instead.
if (!process.env.SHELF_NAME) {
  try {
    const model = require('child_process').execFileSync('/system/bin/getprop', ['ro.product.model'], { timeout: 2000 }).toString().trim();
    if (model) process.env.SHELF_NAME = model;
  } catch (e) {
    /* keep the default */
  }
}
// The app's own WebView is served from http://localhost by Capacitor.
process.env.SHELF_CORS = 'http://localhost';

import('./server.mjs').catch((e) => console.error('ShelfSync node failed to start', e));
