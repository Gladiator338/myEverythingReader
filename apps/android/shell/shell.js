// Runs before the UI bundle inside the Android WebView. The UI is served by
// Capacitor (http://localhost) and talks to this phone's embedded node.
(function () {
  var Native = function () {
    return window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.ShelfNative;
  };
  // Read-aloud: the Android WebView has no speechSynthesis, so use the native engine
  // (@capacitor-community/text-to-speech). Voices are addressed by index there.
  var Tts = function () {
    return window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.TextToSpeech;
  };
  var voiceList = [];
  // This app's private key to its own node. Other apps on the phone can reach 127.0.0.1
  // too, so being local grants nothing: the node only trusts whoever holds this token.
  var localToken = null;
  try { localToken = localStorage.getItem('shelf.localToken'); } catch (e) {}
  if (!localToken || !/^[0-9a-f]{64}$/.test(localToken)) {
    var bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    localToken = Array.prototype.map.call(bytes, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    try { localStorage.setItem('shelf.localToken', localToken); } catch (e) {}
  }
  // The node is started from here (startMode "manual") so it can be handed the token.
  // Only once per process: Node is still running when Android recreates this screen, and
  // starting it a second time crashes the whole app (see ShelfNativePlugin.claimNodeStart).
  var startNode = function () {
    var N = window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.CapacitorNodeJS;
    var S = Native();
    if (!N || !S) return setTimeout(startNode, 50);
    S.claimNodeStart().then(function (r) {
      if (r && r.first) N.start({ env: { SHELF_LOCAL_TOKEN: localToken } }).catch(function () { /* already running */ });
    });
  };
  startNode();
  window.shelf = {
    platform: 'android',
    apiBase: 'http://127.0.0.1:7878',
    localToken: localToken,
    pickFolder: function () {
      var n = Native();
      if (!n) return Promise.resolve(undefined);
      return n.pickFolder().then(
        function (r) { return r && r.path; },
        function (e) { alert(e && e.message ? e.message : String(e)); return undefined; }
      );
    },
    voices: function () {
      var t = Tts();
      if (!t) return Promise.resolve([]);
      return t.getSupportedVoices().then(function (r) {
        voiceList = (r && r.voices) || [];
        return voiceList.map(function (v) { return { id: v.voiceURI, name: v.name, lang: v.lang }; });
      }, function () { return []; });
    },
    speak: function (text, opts) {
      var t = Tts();
      if (!t) return Promise.resolve();
      var args = { text: text, rate: (opts && opts.rate) || 1, category: 'playback' };
      var i = -1;
      for (var k = 0; k < voiceList.length; k++) if (opts && voiceList[k].voiceURI === opts.voice) i = k;
      if (i >= 0) { args.voice = i; args.lang = voiceList[i].lang; }
      return t.speak(args).catch(function () {});
    },
    stopSpeaking: function () {
      var t = Tts();
      return t ? t.stop().catch(function () {}) : Promise.resolve();
    },
  };
})();
