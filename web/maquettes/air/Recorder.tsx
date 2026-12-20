// Un recorder de la maquette : la colonne commune (web/src/cols/Recorder) sur les données simulées.
import { Dropdown, TextInput, openContextMenu, promptDialog, t } from '@strata/ui';
import { ColBody, Column } from '../../src/cols/parts';
import { RecBottom, RecSettings, RecTop, Takes } from '../../src/cols/Recorder';
import { PICS } from './pics';
import { DemoHead, DemoMonitor } from './parts';
import { PROFILES, REC_SERVERS, SOURCES, ext, go, hms, profileOf, rec, recMs, space, tc, tod, toggleSolo, useAir, type Recorder } from './store';

function RecTopOf({ id }: { id: string }) {
  const r = useAir((s) => s.recorders.find((x) => x.id === id)!);
  const now = useAir((s) => s.now);
  const solo = useAir((s) => s.solo === `r${id}`);
  const src = SOURCES.find((s) => s.value === r.source);
  const sp = space(r, now);
  return (
    <RecTop
      monitor={
        <DemoMonitor pic={src?.pic} live seed={id.charCodeAt(0) + 40}>
          {r.rec && <i className="dot on" />}
        </DemoMonitor>
      }
      name={`${r.take}.${ext(r)}`}
      pill={r.rec ? ['REC', 'rec'] : ['READY', 'ready']}
      recorded={<span className={`ax-tc rec${r.rec ? ' on' : ''}`}>{tc(recMs(r, now))}</span>}
      used={1 - sp.free / sp.total}
      usedTitle={`${go(sp.free)} libres`}
      tcNow={<b>{tod()}</b>}
      available={<b>{hms(sp.seconds)}</b>}
      rec={r.rec}
      onRec={() => rec.toggle(id)}
      solo={solo}
      onSolo={() => toggleSolo(`r${id}`)}
      settingsOn={r.tab === 'set'}
      onSettings={() => rec.set(id, { tab: 'set' })}
      label={t}
    />
  );
}

function FreeLeft({ r }: { r: Recorder }) {
  // Pendant l'enregistrement : relu à chaque seconde.
  useAir((s) => (r.rec ? Math.floor(s.now / 1000) : 0));
  return <>{go(space(r, performance.now()).free)} libres</>;
}

function menu(e: React.MouseEvent, rid: string, tid: number, name: string) {
  openContextMenu(e, [
    {
      label: t('Rename'),
      onClick: () =>
        void promptDialog({ title: t('Rename'), value: name, confirm: t('Rename') }).then((v) => {
          if (v?.trim()) rec.renameTake(rid, tid, v.trim());
        }),
    },
    { label: t('Delete'), danger: true, onClick: () => rec.removeTake(rid, tid) },
  ]);
}

function RecBottomOf({ id }: { id: string }) {
  const r = useAir((s) => s.recorders.find((x) => x.id === id)!);
  const off = r.rec;
  const set = (patch: Parameters<typeof rec.set>[1]) => rec.set(r.id, patch);
  const prof = profileOf(r.profile);
  return (
    <RecBottom
      tab={r.tab}
      onTab={(tab) => set({ tab })}
      takes={r.takes.length}
      settings={
        <RecSettings
          source={<Dropdown value={r.source} options={SOURCES.map(({ value, label }) => ({ value, label }))} onChange={(v) => set({ source: v })} disabled={off} />}
          take={<TextInput className="ax-input" value={r.take} disabled={off} onChange={(v) => set({ take: v.replace(/[\\/:*?"<>|]/g, '') })} />}
          profile={<Dropdown value={r.profile} options={PROFILES.filter((p) => r.profiles.includes(p.value)).map((p) => ({ value: p.value, label: p.label, note: p.container }))} onChange={(v) => set({ profile: v })} disabled={off} />}
          spec={prof}
          server={<Dropdown value={r.server} options={REC_SERVERS.map((s) => ({ value: s.value, label: s.label, note: go(s.free) }))} onChange={(v) => set({ server: v })} disabled={off} />}
          free={<FreeLeft r={r} />}
          label={t}
        />
      }
      list={
        <Takes
          takes={r.takes.map((x) => ({ key: x.id, thumb: <img src={PICS[x.pic]} alt="" draggable={false} />, name: x.name, sub: tc(x.durMs), sub2: x.profile }))}
          onMenu={(e, k) => {
            const x = r.takes.find((y) => y.id === k);
            if (x) menu(e, r.id, x.id, x.name);
          }}
          label={t}
        />
      }
      label={t}
    />
  );
}

export function RecorderCol({ id, large }: { id: string; large?: boolean }) {
  const col = `r${id}`;
  const sel = useAir((s) => s.sel === col);
  return (
    <Column sel={sel} large={large} className="ax-rec" data-col={col} onPointerDown={() => useAir.setState({ sel: col })}>
      <DemoHead id={id} kind="recorder" col={col} large={large} />
      <ColBody large={large} top={<RecTopOf id={id} />} bottom={<RecBottomOf id={id} />} />
    </Column>
  );
}
