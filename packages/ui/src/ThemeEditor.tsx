import { useMemo, useState } from 'react';
import type { FontsState, ReaderTheme, ThemesState } from '@shelfsync/core';
import { newId } from './annotations.ts';
import { api } from './api.ts';
import { FONT_CHOICES, allThemes, customFamilyValue, liveFonts, themeVars, usePrefs } from './themes.ts';

/** Create, duplicate, edit and delete reader themes. Custom themes sync to every device. */
export default function ThemeEditor({ themes, fonts }: { themes: ThemesState; fonts: FontsState }) {
  const list = allThemes(themes);
  const [prefs, setPrefs] = usePrefs();
  const [editing, setEditing] = useState<{ id: string; t: ReaderTheme }>();
  const [err, setErr] = useState<string>();
  const fontOptions = useMemo(() => [...FONT_CHOICES, ...liveFonts(fonts).map((f) => ({ label: `${f.family} (yours)`, value: customFamilyValue(f.family) }))], [fonts]);

  const save = async () => {
    if (!editing) return;
    if (!editing.t.name.trim()) return setErr('Give the theme a name');
    try {
      await api.write('@themes', `theme:${editing.id}`, { ...editing.t, name: editing.t.name.trim(), builtIn: undefined });
      setPrefs({ themeId: editing.id, followSystem: false });
      setEditing(undefined);
      setErr(undefined);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const duplicate = (t: ReaderTheme, name = `${t.name} copy`) => setEditing({ id: newId(), t: { ...t, name, builtIn: undefined } });

  return (
    <div className="theme-editor">
      <div className="theme-chips">
        {Object.entries(list).map(([id, t]) => (
          <div key={id} className={`theme-tile ${prefs.themeId === id ? 'on' : ''}`}>
            <button className="theme-chip" style={{ background: t.bg, color: t.fg, fontFamily: t.fontFamily || undefined }} onClick={() => setPrefs({ themeId: id, followSystem: false })}>
              Aa<small>{t.name}</small>
            </button>
            <div className="inline nowrap">
              <button className="ghost tiny" onClick={() => duplicate(t)}>
                Duplicate
              </button>
              {!t.builtIn && (
                <>
                  <button className="ghost tiny" onClick={() => setEditing({ id, t })}>
                    Edit
                  </button>
                  <button
                    className="ghost tiny danger"
                    onClick={() => {
                      if (!confirm(`Delete the theme “${t.name}” on all devices?`)) return;
                      void api.write('@themes', `theme:${id}`, null);
                      if (prefs.themeId === id) setPrefs({ themeId: 'light' });
                    }}
                  >
                    Delete
                  </button>
                </>
              )}
            </div>
          </div>
        ))}
        <button className="ghost theme-new" onClick={() => duplicate(list.light, 'My theme')}>
          + New theme
        </button>
      </div>

      {editing && (
        <div className="theme-form">
          <div className="theme-fields">
            <label>
              Name
              <input value={editing.t.name} onChange={(e) => setEditing({ ...editing, t: { ...editing.t, name: e.target.value } })} />
            </label>
            {(
              [
                ['bg', 'Background'],
                ['fg', 'Text'],
                ['link', 'Links'],
                ['line', 'Lines & borders'],
              ] as const
            ).map(([k, label]) => (
              <label key={k} className="color-field">
                {label}
                <span className="inline nowrap">
                  <input type="color" value={editing.t[k]} onChange={(e) => setEditing({ ...editing, t: { ...editing.t, [k]: e.target.value } })} />
                  <code>{editing.t[k]}</code>
                </span>
              </label>
            ))}
            <label>
              Font
              <select value={editing.t.fontFamily} onChange={(e) => setEditing({ ...editing, t: { ...editing.t, fontFamily: e.target.value } })}>
                {fontOptions.map((f) => (
                  <option key={f.label} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </select>
            </label>
            {(
              [
                ['lineHeight', 'Line height', 1, 2.4, 0.05],
                ['margin', 'Side margins (%)', 0, 20, 1],
                ['paragraphSpacing', 'Paragraph spacing (em)', 0, 2, 0.1],
              ] as const
            ).map(([k, label, min, max, step]) => (
              <label key={k}>
                {label}: <b>{editing.t[k]}</b>
                <input type="range" min={min} max={max} step={step} value={editing.t[k]} onChange={(e) => setEditing({ ...editing, t: { ...editing.t, [k]: Number(e.target.value) } })} />
              </label>
            ))}
            {err && <p className="err-text">{err}</p>}
            <div className="inline">
              <button onClick={() => void save()}>Save theme</button>
              <button className="ghost" onClick={() => setEditing(undefined)}>
                Cancel
              </button>
            </div>
          </div>
          <div className="theme-preview" style={themeVars(editing.t)}>
            <h3>Chapter One</h3>
            <p>
              It was a bright cold day in April, and the clocks were striking thirteen. The <a href="#/settings/themes">hallway smelt</a> of boiled cabbage and old rag mats.
            </p>
            <p>
              <mark>At one end of it a coloured poster</mark>, too large for indoor display, had been tacked to the wall. It depicted simply an enormous face, more than a metre wide.
            </p>
          </div>
        </div>
      )}
    </div>
  );
}
