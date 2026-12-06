// Les fenêtres d'Air : modifier un élément de playlist, choisir une vidéo du MAM.
import { useEffect, useState } from 'react';
import { Dropdown, Modal, t, toast } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import { MODES, dur, parseTc, tc, type Clip, type Item, type Mode } from './types';

export const MODE_LABEL: Record<Mode, string> = { next: 'NEXT', loop: 'LOOP', cue: 'CUE', stop: 'STOP', hold: 'HOLD' };

export function EditItem({ item, fps, onSave, onClose }: { item: Item; fps: number; onSave: (i: Item) => void; onClose: () => void }) {
  const [label, setLabel] = useState(item.label || item.clipName);
  const [inTc, setIn] = useState(item.inMs != null ? tc(item.inMs, fps) : '');
  const [outTc, setOut] = useState(item.outMs != null ? tc(item.outMs, fps) : '');
  const [mode, setMode] = useState<Mode>(item.mode);
  const save = () => {
    const inMs = inTc.trim() ? parseTc(inTc, fps) : null;
    const outMs = outTc.trim() ? parseTc(outTc, fps) : null;
    if ((inTc.trim() && inMs == null) || (outTc.trim() && outMs == null)) return toast(t('Invalid timecode'), 'error');
    if (inMs != null && outMs != null && outMs <= inMs) return toast(t('The out point must be after the in point'), 'error');
    onSave({ ...item, label: label.trim() === item.clipName ? '' : label.trim(), inMs, outMs, mode });
    onClose();
  };
  return (
    <Modal
      title={t('Edit')}
      onClose={onClose}
      onSubmit={save}
      footer={
        <>
          <button type="button" className="st-btn" onClick={onClose}>
            {t('Cancel')}
          </button>
          <button type="submit" className="st-btn primary">
            {t('Save')}
          </button>
        </>
      }
    >
      <div className="air-form">
        <label>
          {t('Name')}
          <input autoFocus value={label} onChange={(e) => setLabel(e.target.value)} />
        </label>
        <div className="air-form2">
          <label>
            IN
            <input className="mono" value={inTc} placeholder="00:00:00:00" onChange={(e) => setIn(e.target.value)} />
          </label>
          <label>
            OUT
            <input className="mono" value={outTc} placeholder={item.recording ? '--:--:--:--' : tc(item.durMs, fps)} onChange={(e) => setOut(e.target.value)} />
          </label>
        </div>
        <label>
          {t('End of the clip')}
          <Dropdown value={mode} options={MODES.map((m) => ({ value: m, label: MODE_LABEL[m] }))} onChange={(v) => setMode(v as Mode)} />
        </label>
      </div>
    </Modal>
  );
}

interface Media {
  id: string;
  name: string;
  group: string;
  durMs: number;
  description: string;
  ready: boolean;
  app: string;
  thumbnail: boolean;
}

/** Une vidéo du MAM, importée dans les clips d'Air. */
export function MamPicker({ onPick, onClose }: { onPick: (c: Clip) => void; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [list, setList] = useState<Media[] | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState('');
  useEffect(() => {
    const h = setTimeout(() => {
      api<{ media: Media[] }>('GET', `/api/mam?q=${encodeURIComponent(q)}`)
        .then((r) => {
          setList(r.media);
          setErr('');
        })
        .catch((e) => setErr(friendly(e)));
    }, 250);
    return () => clearTimeout(h);
  }, [q]);
  const pick = async (m: Media) => {
    setBusy(m.id);
    try {
      const c = await api<Clip>('POST', '/api/mam/import', { id: m.id });
      onPick(c);
      onClose();
    } catch (e) {
      toast(friendly(e), 'error');
    } finally {
      setBusy('');
    }
  };
  return (
    <Modal title="MAM" onClose={onClose} wide>
      <div className="air-mam">
        <input autoFocus className="air-name" placeholder={t('Search')} value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="air-mam-list">
          {err && <p className="air-mam-note">{err}</p>}
          {!err && list?.length === 0 && <p className="air-mam-note">{t('No media')}</p>}
          {list?.map((m) => (
            <button key={m.id} type="button" className="air-mam-row" disabled={!!busy || !m.ready} onClick={() => void pick(m)}>
              <span className="th">{m.thumbnail && <img src={`/api/mam/thumb.jpg?id=${encodeURIComponent(m.id)}`} alt="" loading="lazy" />}</span>
              <span className="nm">
                {m.name}
                <small>{[m.group, m.description].filter(Boolean).join(' · ')}</small>
              </span>
              <span className="d">{busy === m.id ? '…' : m.ready ? dur(m.durMs) : t('NOT READY')}</span>
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}
