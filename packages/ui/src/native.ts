/** Bridge provided by the desktop (Electron preload) or Android shell; absent in a plain browser. */
export interface NativeBridge {
  platform: 'electron' | 'android';
  pickFolder(): Promise<string | undefined>;
  /** Where this device's node is, when the UI isn't served by the node (Android). */
  apiBase?: string;
  /** the shell's private token for its own node (Android) */
  localToken?: string;
  /** native text-to-speech (Android WebView has no speechSynthesis) */
  speak?(text: string, opts: { rate: number; voice?: string }): Promise<void>;
  stopSpeaking?(): Promise<void>;
  voices?(): Promise<{ id: string; name: string; lang: string }[]>;
  /** The desktop's mini reader, docked in a bottom corner of the screen. `loc` is a ?loc= value. */
  mini?: {
    /** dock a book (or the last one read) in the corner, hiding the main window */
    show(bookId?: string, loc?: string): void;
    /** open a book (or the library) in the main window, hiding the mini reader */
    expand(bookId?: string, loc?: string): void;
    hide(): void;
  };
}
declare global {
  interface Window {
    shelf?: NativeBridge;
  }
}
export const native = (): NativeBridge | undefined => window.shelf;
