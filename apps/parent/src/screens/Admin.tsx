// The owner's Admin settings (ADR 0035): every setting the server runs with, in sections, each with
// plain words on what it does and when a change takes effect. Drawn from what the server declares,
// so a new setting appears here without a change to this screen.
import type { AdminSetting, AdminSettingsView } from '@family-time/schemas';
import { useCallback, useEffect, useState } from 'react';
import { api } from '../api';
import { Icon } from '../icons';
import { navigate } from '../router';
import { useToast } from '../toast';

const SOURCE_WORDS: Record<AdminSetting['source'], string> = {
  admin: 'Set here.',
  server: 'Set when Family time was installed. Save it here to change it from this screen.',
  default: 'Using the default.',
};

const APPLIES_WORDS: Record<AdminSetting['applies'], { note: string; saved: string }> = {
  now: { note: 'Takes effect straight away.', saved: 'Saved. Family time is using it now.' },
  'next-update': { note: 'Takes effect after the next ./scripts/update.sh.', saved: 'Saved. It takes effect the next time you run ./scripts/update.sh.' },
};

function SettingRow({ s, onSaved }: { s: AdminSetting; onSaved: () => void }) {
  const toast = useToast();
  // A secret is never sent here, so its box starts empty: typing replaces it.
  const shownValue = s.secret || s.value === null ? '' : String(s.value);
  const [draft, setDraft] = useState(shownValue);
  const [problem, setProblem] = useState<string>();
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(shownValue), [shownValue]);
  const id = `admin-${s.key}`;

  const save = async (value: string | number | null) => {
    setProblem(undefined);
    setSaving(true);
    try {
      await api('PUT', `/api/admin/settings/${s.key}`, { value });
      toast(APPLIES_WORDS[s.applies].saved);
      onSaved();
    } catch (err) {
      setProblem((err as Error).message);
    } finally {
      setSaving(false);
    }
  };
  const changed = draft !== shownValue;

  return (
    <div className="form">
      <label htmlFor={id} className="label">
        {s.label}
      </label>
      <p className="hint" id={`${id}-help`}>
        {s.help}
      </p>
      {s.input === 'choice' ? (
        <select id={id} className="field" aria-describedby={`${id}-help ${id}-state`} value={draft} disabled={saving} onChange={(e) => void save(e.target.value)}>
          {(s.choices ?? []).map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </select>
      ) : (
        <input
          id={id}
          className={s.input === 'number' ? 'field tnum' : 'field'}
          type={s.secret ? 'password' : s.input === 'number' ? 'number' : 'text'}
          inputMode={s.input === 'number' ? 'numeric' : s.input === 'url' ? 'url' : undefined}
          placeholder={s.placeholder}
          aria-describedby={`${id}-help ${id}-state`}
          aria-invalid={problem ? true : undefined}
          value={draft}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => setDraft(e.target.value)}
        />
      )}
      {problem ? (
        <p className="hint" role="alert">
          {problem}
        </p>
      ) : null}
      <p className="hint" id={`${id}-state`}>
        {s.secret ? (s.isSet ? 'Saved, and kept hidden.' : 'Not set yet.') : SOURCE_WORDS[s.source]} {APPLIES_WORDS[s.applies].note}
      </p>
      {s.input !== 'choice' ? (
        <div className="label-row">
          <button type="button" className="btn" disabled={!changed || saving} onClick={() => void save(draft.trim() === '' ? null : s.input === 'number' ? Number(draft) : draft.trim())}>
            Save
          </button>
          {s.source === 'admin' ? (
            <button type="button" className="btn btn-quiet" disabled={saving} onClick={() => void save(null)}>
              {s.hasServerValue ? 'Use the setting from installation' : 'Use the default'}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function Admin() {
  const [view, setView] = useState<AdminSettingsView>();
  const [error, setError] = useState<string>();
  const load = useCallback(async () => {
    try {
      setView(await api<AdminSettingsView>('GET', '/api/admin/settings'));
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  return (
    <main className="screen" aria-label="Admin">
      <div className="large">
        <button type="button" className="back" onClick={() => navigate('/settings')}>
          <Icon name="left" />
          Settings
        </button>
        <h1>Admin</h1>
        <p>The settings Family time runs on, in one place. Each one says when a change takes effect.</p>
      </div>

      {error && !view ? (
        <div className="sec">
          <p className="empty-large" role="alert">
            {error}
          </p>
          <button type="button" className="btn btn-quiet" onClick={() => void load()}>
            Try again
          </button>
        </div>
      ) : null}
      {!view && !error ? <p className="empty-large">Loading.</p> : null}

      {view ? (
        <nav className="sec" aria-label="Admin sections">
          <div className="group">
            {view.sections.map((sec) => (
              <a key={sec.id} className="row" href={`#admin-${sec.id}`}>
                <span className="row-text">
                  {sec.title}
                  <small>{sec.intro}</small>
                </span>
              </a>
            ))}
          </div>
        </nav>
      ) : null}

      {view?.sections.map((sec) => (
        <section key={sec.id} className="sec" aria-labelledby={`admin-${sec.id}`}>
          <div className="sec-head">
            <h2 id={`admin-${sec.id}`}>{sec.title}</h2>
          </div>
          <p className="hint">{sec.intro}</p>
          {sec.settings.map((s) => (
            <SettingRow key={s.key} s={s} onSaved={() => void load()} />
          ))}
        </section>
      ))}
    </main>
  );
}
