// Un recorder : moniteur de la source, temps enregistré, REC, puis réglages et prises.
import { memo } from 'react';
import { Disc, Ellipsis, HardDrive, SlidersHorizontal } from 'lucide-react';
import { Dropdown, Empty, Field, TextInput, openContextMenu, promptDialog } from '@strata/ui';
import { PICS } from './pics';
import { ColHead, Column, Monitor } from './parts';
import { AUDIOS, CODECS, CONTAINERS, SERVERS, SOURCES, ext, go, hms, rec, recMs, space, tc, tod, useAir, type Recorder } from './store';

function RecTop({ id }: { id: string }) {
  const r = useAir((s) => s.recorders.find((x) => x.id === id)!);
  const now = useAir((s) => s.now);
  const src = SOURCES.find((s) => s.value === r.source);
  const sp = space(r, now);
  return (
    <>
      <Monitor pic={src?.pic} live seed={id.charCodeAt(0) + 40}>
        {r.rec && <i className="dot on" />}
      </Monitor>
      <div className="mq-meta-line">
        <b className="mq-clip">
          {r.take}.{ext(r)}
        </b>
        <span className={`air-pill ${r.rec ? 'rec' : 'ready'}`}>
          {r.rec && <i />}
          {r.rec ? 'REC' : 'READY'}
        </span>
      </div>
      <div className="mq-big">
        <span className="mq-cap">Enregistré</span>
        <span className={`mq-tc rec${r.rec ? ' on' : ''}`}>{tc(recMs(r, now))}</span>
      </div>
      <div className="mq-scrub">
        <div className="air-bar mq-bar mq-cap-bar" title={`${go(sp.free)} libres`}>
          <div className="done" style={{ width: `${(1 - sp.free / sp.total) * 100}%` }} />
        </div>
        <div className="mq-ticks" />
      </div>
      <div className="mq-pair">
        <span>
          <small>Source TC</small>
          <b>{tod()}</b>
        </span>
        <span>
          <small>Disponible ≈</small>
          <b>{hms(sp.seconds)}</b>
        </span>
      </div>
      <div className="mq-transport">
        <button type="button" className={`air-btn rec mq-rec${r.rec ? ' on' : ''}`} onClick={() => rec.toggle(id)}>
          <i />
          {r.rec ? 'STOP' : 'REC'}
        </button>
        <button
          type="button"
          className={`mq-ib${r.tab === 'set' ? ' on' : ''}`}
          title="Réglages"
          onClick={(e) => {
            rec.set(id, { tab: 'set' });
            e.currentTarget.closest('.mq-col')?.querySelector('.mq-bottom')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
          }}
        >
          <SlidersHorizontal size={15} />
        </button>
      </div>
    </>
  );
}

function Settings({ r }: { r: Recorder }) {
  const off = r.rec;
  const set = (patch: Parameters<typeof rec.set>[1]) => rec.set(r.id, patch);
  return (
    <div className="mq-form">
      <Field label="Source vidéo" group>
        <Dropdown value={r.source} options={SOURCES.map(({ value, label }) => ({ value, label }))} onChange={(v) => set({ source: v })} disabled={off} />
      </Field>
      <Field label="Nom de la prise">
        <TextInput className="mq-input" value={r.take} disabled={off} onChange={(v) => set({ take: v.replace(/[\\/:*?"<>|]/g, '') })} />
      </Field>
      <Field label="Serveur de fichiers" group>
        <Dropdown value={r.server} options={SERVERS.map((s) => ({ value: s.value, label: s.label, note: go(s.free) }))} onChange={(v) => set({ server: v })} disabled={off} />
      </Field>
      <Field label="Codec vidéo" group>
        <Dropdown value={r.codec} options={CODECS.map((c) => ({ value: c.value, label: c.label, note: `${c.mbps} Mb/s` }))} onChange={(v) => set({ codec: v })} disabled={off} />
      </Field>
      <Field label="Conteneur" group>
        <Dropdown value={r.container} options={CONTAINERS} onChange={(v) => set({ container: v })} disabled={off} />
      </Field>
      <Field label="Audio · 48 kHz" group>
        <Dropdown value={r.audio} options={AUDIOS.map(({ value, label }) => ({ value, label }))} onChange={(v) => set({ audio: v })} disabled={off} />
      </Field>
      <div className="mq-free">
        <HardDrive size={14} />
        <span className="grow" />
        <FreeLeft r={r} />
      </div>
    </div>
  );
}

function FreeLeft({ r }: { r: Recorder }) {
  // Pendant l'enregistrement : relu à chaque seconde.
  useAir((s) => (r.rec ? Math.floor(s.now / 1000) : 0));
  return <span>{go(space(r, performance.now()).free)} libres</span>;
}

function Takes({ r }: { r: Recorder }) {
  if (!r.takes.length) return <Empty icon={Disc} text="Aucune prise" />;
  return (
    <div className="mq-list flat">
      {r.takes.map((t) => (
        <div key={t.id} className="air-row mq-row" onContextMenu={(e) => menu(e, r.id, t.id, t.name)}>
          <span className="air-th mq-th">
            <img src={PICS[t.pic]} alt="" draggable={false} />
          </span>
          <div className="mq-rinfo">
            <span className="nm">{t.name}</span>
            <span className="mq-sub">{tc(t.durMs)}</span>
            <span className="mq-sub">{t.codec}</span>
          </div>
          <button type="button" className="mq-ib sm" title="Plus" onClick={(e) => menu(e, r.id, t.id, t.name)}>
            <Ellipsis size={14} />
          </button>
        </div>
      ))}
    </div>
  );
}

function menu(e: React.MouseEvent, rid: string, tid: number, name: string) {
  e.preventDefault();
  e.stopPropagation();
  openContextMenu(e, [
    {
      label: 'Renommer',
      onClick: () =>
        void promptDialog({ title: 'Renommer', value: name, confirm: 'Renommer' }).then((v) => {
          if (v?.trim()) rec.renameTake(rid, tid, v.trim());
        }),
    },
    { label: 'Supprimer', danger: true, onClick: () => rec.removeTake(rid, tid) },
  ]);
}

const RecBottom = memo(function RecBottom({ r }: { r: Recorder }) {
  return (
    <>
      <div className="mq-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={r.tab === 'set'} className={r.tab === 'set' ? 'on' : ''} onClick={() => rec.set(r.id, { tab: 'set' })}>
          Réglages
        </button>
        <button type="button" role="tab" aria-selected={r.tab === 'takes'} className={r.tab === 'takes' ? 'on' : ''} onClick={() => rec.set(r.id, { tab: 'takes' })}>
          Prises <span className="mq-n">{r.takes.length}</span>
        </button>
      </div>
      <div className="mq-pane">{r.tab === 'set' ? <Settings r={r} /> : <Takes r={r} />}</div>
    </>
  );
});

function RecBottomOf({ id }: { id: string }) {
  const r = useAir((s) => s.recorders.find((x) => x.id === id)!);
  return <RecBottom r={r} />;
}

export function RecorderCol({ id, large }: { id: string; large?: boolean }) {
  const col = `r${id}`;
  return (
    <Column col={col} large={large} className="mq-rec">
      <ColHead id={id} kind="recorder" col={col} large={large} />
      <div className={large ? 'air-bbody' : 'mq-body'}>
        <div className={`mq-top${large ? ' air-bl' : ''}`}>
          <RecTop id={id} />
        </div>
        <div className={`mq-bottom${large ? ' air-br' : ''}`}>
          <RecBottomOf id={id} />
        </div>
      </div>
    </Column>
  );
}
