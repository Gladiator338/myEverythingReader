import { useState } from 'react';
import { api, deviceLabel } from './api.ts';

/** Shown to a browser that isn't paired with this node yet. */
export default function Pair({ nodeName, onPaired }: { nodeName: string; onPaired(): void }) {
  const [code, setCode] = useState('');
  const [error, setError] = useState<string>();
  return (
    <div className="pair">
      <p className="pair-brand">
        <span className="brand-ribbon" aria-hidden="true" />
        ShelfSync
      </p>
      <h1>Connect to {nodeName}</h1>
      <p className="muted">Enter the six-digit code from a device that already has ShelfSync. You'll find it there under Settings, Show pairing code.</p>
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await api.pair(code.trim(), deviceLabel());
            onPaired();
          } catch (err) {
            setError((err as Error).message);
          }
        }}
      >
        <input autoFocus inputMode="numeric" autoComplete="one-time-code" aria-label="Pairing code" maxLength={6} placeholder="000000" value={code} onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))} />
        <button type="submit" disabled={code.length !== 6}>
          Pair this browser
        </button>
      </form>
      {error && <p className="notice err">{error}</p>}
    </div>
  );
}
