// Les enregistrements de la maquette : la vue commune (web/src/cols/Clips) sur les prises simulées.
import { useState } from 'react';
import { Disc, Pencil, Search, Trash2 } from 'lucide-react';
import { Empty, promptDialog, t } from '@strata/ui';
import { ClipCard, ClipSide, ClipsBar, ClipsLayout } from '../../src/cols/Clips';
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
  const list = needle ? all.filter((x) => x.name.toLocaleLowerCase('fr').includes(needle)) : all;
  const cur = all.find((x) => x.id === sel) ?? list[0];
  return (
    <ClipsLayout
      bar={<ClipsBar q={q} onQ={setQ} count={list.length} label={t} />}
      side={
        cur && (
          <ClipSide
            pv={
              <div className="pv">
                <img src={PICS[cur.pic]} alt="" />
              </div>
            }
            name={cur.name}
            kv={[
              [t('Duration'), tc(cur.durMs), true],
              [t('Start'), clock(cur.at)],
              ['Recorder', cur.rec],
              [t('Profile'), cur.profile],
              [t('Server'), cur.server],
            ]}
            actions={
              <>
                <button
                  type="button"
                  className="st-btn"
                  onClick={() =>
                    void promptDialog({ title: t('Rename'), value: cur.name, confirm: t('Rename') }).then((v) => {
                      if (v?.trim()) rec.renameTake(cur.rec, cur.id, v.trim());
                    })
                  }
                >
                  <Pencil size={14} />
                  {t('Rename')}
                </button>
                <button type="button" className="st-btn danger" onClick={() => rec.removeTake(cur.rec, cur.id)}>
                  <Trash2 size={14} />
                  {t('Delete')}
                </button>
              </>
            }
          />
        )
      }
    >
      {list.length ? (
        <div className="air-cl-grid">
          {list.map((x) => (
            <ClipCard
              key={x.id}
              on={cur?.id === x.id}
              thumb={<img src={PICS[x.pic]} alt="" />}
              d={tc(x.durMs)}
              name={x.name}
              m={`${clock(x.at)} · Recorder ${x.rec}`}
              p={`${x.profile} · ${x.server}`}
              onClick={() => setSel(x.id)}
            />
          ))}
        </div>
      ) : (
        <Empty icon={needle ? Search : Disc} text={t(needle ? 'No recording' : 'No take')} />
      )}
    </ClipsLayout>
  );
}
