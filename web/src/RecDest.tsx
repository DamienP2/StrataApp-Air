// Les destinations d'un recorder : le disque d'Air et les serveurs de stockage du Core permis à
// Air, chacun avec ses profils et son état (joignable, place) ; la fenêtre de choix ; les toasts
// de fin d'envoi.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowUp, Check, CircleHelp, Cloud, HardDrive, Lock, Plus, Server, TriangleAlert, Unplug } from 'lucide-react';
import { t } from '@strata/ui';
import { api } from './api';
import { report } from './errors';
import { CODECS, codecName } from './Setup';
import type { Channel, RecDest, SentClip, Spec } from './types';

/** « 4 h 10 », « 35 min ». */
export function span(s: number): string {
  const m = Math.floor(s / 60);
  return m >= 60 ? `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')}` : `${m} min`;
}

const profName = (id: string, profiles: Spec[]) => profiles.find((p) => p.id === id)?.name ?? (id.startsWith('profile:') ? id.slice(8) : codecName(id));
const profSpec = (id: string, profiles: Spec[]) => profiles.find((p) => p.id === id)?.spec;

function Ico({ d }: { d: RecDest }) {
  const s = d.health.state;
  const Kind = d.kind === 'air' ? HardDrive : d.kind === 'webdav' ? Cloud : Server;
  const Badge = s === 'ok' ? Check : s === 'off' ? Unplug : s === 'unknown' ? CircleHelp : TriangleAlert;
  return (
    <span className={`rd-ico ${s}`} title={d.health.error ?? undefined}>
      <Kind size={17} />
      <i className="rd-st">
        <Badge />
      </i>
    </span>
  );
}

function Stat({ d }: { d: RecDest }) {
  const h = d.health;
  if (h.state === 'off') return <span className="rd-bad">{t('Unreachable')}</span>;
  if (d.sending)
    return (
      <span className="rd-up" title={t('Sending')}>
        <ArrowUp size={14} />
      </span>
    );
  if (h.seconds == null || h.free == null) return null;
  const used = h.total ? Math.min(1, Math.max(0.02, 1 - h.free / h.total)) : null;
  return (
    <span className={`rd-g ${h.state === 'full' ? 'bad' : h.state === 'low' ? 'low' : ''}`}>
      {used != null && (
        <span className="rd-bar">
          <i style={{ width: `${Math.round(used * 100)}%` }} />
        </span>
      )}
      <em>{span(h.seconds)}</em>
    </span>
  );
}

type Pick = { id: string; profiles: string[] };

/** Les lignes de destination d'un recorder et le bouton qui ouvre leur choix. */
export function RecDests({ ch, profiles = [], canEdit, canProfile, canOpen }: { ch: Channel; profiles?: Spec[]; canEdit: boolean; canProfile: boolean; canOpen: boolean }) {
  const all = ch.destinations ?? [];
  const [open, setOpen] = useState(false);
  const btn = useRef<HTMLButtonElement>(null);
  return (
    <div className="rd">
      {all
        .filter((d) => d.on)
        .map((d) => (
          <div key={d.id} className={`rd-row ${d.health.state}${d.sending ? ' sending' : ''}`}>
            <Ico d={d} />
            <span className="rd-main">
              <span className="rd-name">{d.name}</span>
              <span className="rd-chips">
                {d.profiles.map((p) => (
                  <span key={p} className="rd-chip" title={profSpec(p, profiles)}>
                    {profName(p, profiles)}
                  </span>
                ))}
              </span>
            </span>
            <span className="rd-stat">
              <Stat d={d} />
            </span>
          </div>
        ))}
      {canOpen && (
        <button ref={btn} type="button" className={`rd-add${open ? ' on' : ''}`} aria-label={t('Destinations')} title={t('Destinations')} onClick={() => setOpen(!open)}>
          <Plus size={14} />
        </button>
      )}
      {open && <DestPicker ch={ch} profiles={profiles} canEdit={canEdit} canProfile={canProfile} anchor={btn.current} onClose={() => setOpen(false)} />}
    </div>
  );
}

/** La fenêtre de choix : une case par destination (`canEdit`), ses profils en puces (`canProfile`) ; cadenas sur ce qui n'est pas permis. */
export function DestPicker({ ch, profiles, canEdit, canProfile, anchor, onClose }: { ch: Channel; profiles: Spec[]; canEdit: boolean; canProfile: boolean; anchor: HTMLElement | null; onClose: () => void }) {
  const server = ch.destinations ?? [];
  const key = JSON.stringify(server.map((d) => [d.id, d.on, d.profiles]));
  // Ce qui vient d'être choisi, jusqu'à ce que le serveur le dise.
  const [draft, setDraft] = useState<Pick[] | null>(null);
  useEffect(() => setDraft(null), [key]);
  const chosen: Pick[] = draft ?? server.filter((d) => d.on).map((d) => ({ id: d.id, profiles: d.profiles }));
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || !anchor) return;
    const r = anchor.getBoundingClientRect();
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const left = Math.max(8, Math.min(window.innerWidth - w - 8, r.left));
    const top = r.bottom + 6 + h > window.innerHeight - 8 ? Math.max(8, r.top - 6 - h) : r.bottom + 6;
    setPos({ left, top });
  }, [anchor, key]);
  useEffect(() => {
    const down = (e: MouseEvent) => {
      const n = e.target as Node;
      if (!box.current?.contains(n) && !anchor?.contains(n)) onClose();
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', down);
      document.removeEventListener('keydown', esc);
    };
  }, [anchor, onClose]);

  const save = (next: Pick[]) => {
    setDraft(next);
    api('PUT', `/api/channels/${ch.id}`, { destinations: next }).catch((e) => {
      setDraft(null);
      report(e);
    });
  };
  const okProf = (p: string) => !ch.allowedCodecs?.length || ch.allowedCodecs.includes(p);
  const options = (mine: string[]) => {
    const base = profiles.length ? profiles.map((p) => p.id ?? '').filter(Boolean) : CODECS.map((c) => c[0]);
    return [...base, ...mine.filter((p) => !base.includes(p))];
  };
  const airFirst = chosen.find((x) => x.id === 'air')?.profiles[0] ?? 'copy';
  const flipDest = (d: RecDest) => {
    if (d.id === 'air') return;
    const cur = chosen.find((x) => x.id === d.id);
    const first = okProf(airFirst) ? airFirst : options([]).find(okProf);
    if (cur) save(chosen.filter((x) => x.id !== d.id));
    else if (first) save([...chosen, { id: d.id, profiles: [first] }]);
  };
  const flipProf = (d: RecDest, p: string) => {
    const cur = chosen.find((x) => x.id === d.id);
    if (!cur) return save([...chosen, { id: d.id, profiles: [p] }]);
    const has = cur.profiles.includes(p);
    const profs = has ? cur.profiles.filter((x) => x !== p) : [...cur.profiles, p];
    if (!profs.length) {
      if (d.id === 'air') return;
      return save(chosen.filter((x) => x.id !== d.id));
    }
    save(chosen.map((x) => (x.id === d.id ? { ...x, profiles: profs } : x)));
  };

  return (
    <div ref={box} className="pp" style={pos ? { position: 'fixed', left: pos.left, top: pos.top } : { position: 'fixed', visibility: 'hidden' }} onMouseDown={(e) => e.stopPropagation()}>
      <div className="pp-h">
        <b>{ch.id}</b>
        <span className="pp-t">{t('Destinations')}</span>
      </div>
      {server.map((d) => {
        const mine = chosen.find((x) => x.id === d.id);
        const on = !!mine;
        const free = canEdit && d.allowed;
        return (
          <div key={d.id} className={`pp-row${free || (canProfile && d.allowed) ? '' : ' dis'}`}>
            <button type="button" className={`pp-box${on ? ' on' : ''}${free ? '' : ' lock'}`} aria-pressed={on} aria-label={d.name} disabled={!free || d.id === 'air'} onClick={() => flipDest(d)}>
              {free ? on && <Check /> : <Lock size={11} />}
            </button>
            <Ico d={d} />
            <span className="pp-name">{d.name}</span>
            <span className="pp-stat">
              <Stat d={{ ...d, sending: false }} />
            </span>
            <span className="pp-chips">
              {options(mine?.profiles ?? []).map((p) => {
                const pon = !!mine?.profiles.includes(p);
                // Un profil qui ajoute ou retire le serveur demande aussi de le choisir.
                const adds = !mine || (pon && mine.profiles.length === 1);
                const lock = !d.allowed || !canProfile || (adds && d.id !== 'air' && !canEdit) || !okProf(p);
                return (
                  <button key={p} type="button" className={`rd-chip big${pon ? '' : ' off'}${lock ? ' lock' : ''}`} title={profSpec(p, profiles)} disabled={lock} onClick={() => flipProf(d, p)}>
                    {lock && <Lock />}
                    {profName(p, profiles)}
                  </button>
                );
              })}
            </span>
          </div>
        );
      })}
    </div>
  );
}

/** Les toasts de fin d'envoi (un clip arrivé sur un serveur, ou pas). */
export function SentToasts({ sent }: { sent?: SentClip[] }) {
  const seen = useRef<Map<string, string> | null>(null);
  const [list, setList] = useState<{ id: number; text: string; error: boolean }[]>([]);
  const n = useRef(0);
  useEffect(() => {
    if (!sent) return;
    const first = seen.current == null;
    const was = seen.current ?? new Map<string, string>();
    const add: { id: number; text: string; error: boolean }[] = [];
    for (const s of sent) {
      if (!first && s.state !== 'running' && was.get(s.key) !== s.state) add.push({ id: ++n.current, text: `${s.clip} · ${s.serverName}`, error: s.state === 'error' });
      was.set(s.key, s.state);
    }
    seen.current = was;
    if (!add.length) return;
    setList((l) => [...l, ...add].slice(-4));
    const ids = add.map((x) => x.id);
    setTimeout(() => setList((l) => l.filter((x) => !ids.includes(x.id))), 6000);
  }, [sent]);
  if (!list.length) return null;
  return (
    <div className="rd-toasts" role="status" aria-live="polite">
      {list.map((x) => (
        <div key={x.id} className={`rd-toast${x.error ? ' error' : ''}`} title={x.error ? t('Not sent') : undefined}>
          {x.error ? <TriangleAlert size={15} /> : <Check size={15} />}
          <span>{x.text}</span>
        </div>
      ))}
    </div>
  );
}
