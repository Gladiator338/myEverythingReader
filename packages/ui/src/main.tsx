import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
// Bundled, not fetched: the app works on a LAN with no internet.
import '@fontsource-variable/literata/opsz.css';
import '@fontsource/atkinson-hyperlegible-next/latin-400.css';
import '@fontsource/atkinson-hyperlegible-next/latin-600.css';
import '@fontsource/atkinson-hyperlegible-next/latin-700.css';
import './styles.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Installable, offline-capable web app where the browser allows service workers (localhost or
// HTTPS). Plain-http LAN addresses aren't secure contexts, so there this is a no-op. The desktop
// and Android apps don't need it.
if ('serviceWorker' in navigator && window.isSecureContext && !window.shelf && import.meta.env.PROD) {
  window.addEventListener('load', () => void navigator.serviceWorker.register('/sw.js').catch(() => {}));
}
