/**
 * Read-aloud. Browsers and Electron use the Web Speech API. The Android WebView has none,
 * so the Android shell provides window.shelf.speak (Capacitor text-to-speech plugin).
 */
export interface Voice {
  id: string;
  name: string;
  lang: string;
}

export const ttsAvailable = () => !!window.shelf?.speak || 'speechSynthesis' in window;

export async function voices(): Promise<Voice[]> {
  if (window.shelf?.voices) return window.shelf.voices();
  if (!('speechSynthesis' in window)) return [];
  const get = () => speechSynthesis.getVoices().map((v) => ({ id: v.voiceURI, name: v.name, lang: v.lang }));
  if (get().length) return get();
  await new Promise((r) => {
    speechSynthesis.addEventListener('voiceschanged', r, { once: true });
    setTimeout(r, 1500);
  });
  return get();
}

/** Speaks one chunk; resolves when it has finished (or was stopped). */
export function speak(text: string, opts: { rate: number; voice?: string }): Promise<void> {
  if (window.shelf?.speak) return window.shelf.speak(text, opts);
  return new Promise((resolve) => {
    const u = new SpeechSynthesisUtterance(text);
    u.rate = opts.rate;
    const v = speechSynthesis.getVoices().find((x) => x.voiceURI === opts.voice);
    if (v) {
      u.voice = v;
      u.lang = v.lang;
    }
    u.onend = () => resolve();
    u.onerror = () => resolve();
    speechSynthesis.speak(u);
  });
}

export function stopSpeaking() {
  if (window.shelf?.stopSpeaking) void window.shelf.stopSpeaking();
  else if ('speechSynthesis' in window) speechSynthesis.cancel();
}

/** Sentences, merged into chunks short enough for every engine. */
export function chunks(text: string): string[] {
  const sentences = text.replace(/\s+/g, ' ').match(/[^.!?。！？]+[.!?。！？]*["”’)]*\s*/g) ?? [];
  const out: string[] = [];
  let cur = '';
  for (const s of sentences) {
    if ((cur + s).length > 220 && cur) {
      out.push(cur.trim());
      cur = '';
    }
    cur += s;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}
