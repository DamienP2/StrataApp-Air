// Les enregistrements des recorders : les prises du jour, la dernière en premier.
import { useState } from 'react';
import { Disc, Pencil, Search, Trash2, X } from 'lucide-react';
import { Empty, promptDialog } from '@strata/ui';
import { PICS } from './pics';
import { rec, tc, useAir, type Take } from './store';

const clock = (ms: number) => {
  const s = Math.floor(ms / 1000);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(Math.floor(s / 3600) % 24)}:${p(Math.floor(s / 60) % 60)}`;
};

export function ClipsView() {
  const recorders = useAir((s) => s.recorders);
  const archive = useAir((s) => s.archive);
  const [q, setQ] = useState('');
  const [sel, setSel] = useState<number | null>(null);
  const all: Take[] = [...recorders.flatMap((r) => r.takes), ...archive].sort((a, b) => b.at - a.at);
  const needle = q.trim().toLocaleLowerCase('fr');
  const list = needle ? all.filter((t) => t.name.toLocaleLowerCase('fr').includes(needle)) : all;
  const cur = all.find((t) => t.id === sel) ?? list[0];
  return (
    <div className="air-clips">
      <div className="air-cl-main">
        <div className="air-cl-bar">
          <label className="mq-search wide">
            <Search size={14} />
            <input value={q} placeholder="Rechercher" spellCheck={false} onChange={(e) => setQ(e.target.value)} />
            {q && (
              <button type="button" className="mq-ib sm" title="Effacer" onClick={() => setQ('')}>
                <X size={13} />
              </button>
            )}
          </label>
          <span className="air-cl-n">{list.length}</span>
        </div>
        {list.length ? (
          <div className="air-cl-grid">
            {list.map((t) => (
              <button key={t.id} type="button" className={`air-cl${cur?.id === t.id ? ' on' : ''}`} onClick={() => setSel(t.id)}>
                <span className="th">
                  <img src={PICS[t.pic]} alt="" />
                  <span className="d">{tc(t.durMs)}</span>
                </span>
                <b>{t.name}</b>
                <span className="m">
                  {clock(t.at)} · Recorder {t.rec}
                </span>
                <span className="p">
                  {t.profile} · {t.server}
                </span>
              </button>
            ))}
          </div>
        ) : (
          <Empty icon={needle ? Search : Disc} text={needle ? 'Aucun enregistrement' : 'Aucune prise'} />
        )}
      </div>
      {cur && (
        <aside className="air-cl-side">
          <div className="pv">
            <img src={PICS[cur.pic]} alt="" />
          </div>
          <h3>{cur.name}</h3>
          <div className="air-cl-kv">
            <span>Durée</span>
            <b className="mono">{tc(cur.durMs)}</b>
            <span>Début</span>
            <b>{clock(cur.at)}</b>
            <span>Recorder</span>
            <b>{cur.rec}</b>
            <span>Profil</span>
            <b>{cur.profile}</b>
            <span>Serveur</span>
            <b>{cur.server}</b>
          </div>
          <div className="mq-cl-act">
            <button
              type="button"
              className="st-btn"
              onClick={() =>
                void promptDialog({ title: 'Renommer', value: cur.name, confirm: 'Renommer' }).then((v) => {
                  if (v?.trim()) rec.renameTake(cur.rec, cur.id, v.trim());
                })
              }
            >
              <Pencil size={14} />
              Renommer
            </button>
            <button type="button" className="st-btn danger" onClick={() => rec.removeTake(cur.rec, cur.id)}>
              <Trash2 size={14} />
              Supprimer
            </button>
          </div>
        </aside>
      )}
    </div>
  );
}
