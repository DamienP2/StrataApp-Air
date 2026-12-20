// Ajouter de la maquette : la fenêtre commune (web/src/cols/Browse) sur les serveurs de lecture
// simulés ; l'import du poste est simulé (une seconde et demie), puis le fichier va dans la playlist.
import { useMemo, useState } from 'react';
import { Dropdown, t } from '@strata/ui';
import { BrowseBox, BrowseEmpty, BrowseSide, DirRow, FileRow, type UpView } from '../../src/cols/Browse';
import { PICS } from './pics';
import { PLAY_SERVERS, cmd, setUi, size, tc, useAir, type FileEntry } from './store';

const KIND: Record<string, string> = { smb: 'SMB', nfs: 'NFS', sftp: 'SFTP', webdav: 'WebDAV', dir: 'Dossier' };
const parent = (d: string) => (d === '/' ? '/' : d.slice(0, d.lastIndexOf('/')) || '/');
const inside = (d: string, root: string) => root === '/' || d === root || d.startsWith(`${root}/`);

export function Browse() {
  const to = useAir((s) => s.importTo);
  if (!to) return null;
  return <BrowseOf to={to} />;
}

function BrowseOf({ to }: { to: string }) {
  const files = useAir((s) => s.files);
  const tab = useAir((s) => {
    const p = s.players.find((x) => x.id === to);
    return p?.tabs.find((x) => x.id === p.tab)?.name ?? '';
  });
  const [server, setServer] = useState(PLAY_SERVERS[0].value);
  const [dir, setDir] = useState('/');
  const [q, setQ] = useState('');
  const [on, setOn] = useState<number[]>([]);
  const [focus, setFocus] = useState<number | null>(null);
  const [ups, setUps] = useState<UpView[]>([]);
  const close = () => setUi({ importTo: null });
  const upload = (list: File[]) => {
    for (const f of list) {
      const id = Math.random();
      const video = /\.(mxf|mov|mp4|m4v|ts|mts|mpg|mkv|avi|webm|jpe?g|png)$/i.test(f.name);
      setUps((u) => [...u, { id, name: f.name, pct: 0, error: video ? undefined : 'Pas une vidéo' }]);
      if (!video) continue;
      const t0 = performance.now();
      const tick = setInterval(() => {
        const pct = Math.min(1, (performance.now() - t0) / 1500);
        setUps((u) => u.map((x) => (x.id === id ? { ...x, pct, done: pct >= 1 } : x)));
        if (pct < 1) return;
        clearInterval(tick);
        cmd.addFiles(to, [{ id: Math.floor(id * 1e9), server: 'poste', dir: '/', name: f.name, durMs: 30_000, format: '1080i50', size: f.size, pic: 'mire' }]);
      }, 100);
    }
  };
  const add = (list = files.filter((f) => on.includes(f.id))) => {
    if (!list.length) return;
    cmd.addFiles(to, list);
    close();
  };

  const mine = files.filter((f) => f.server === server);
  // Les sous-dossiers directs du dossier ouvert.
  const dirs = useMemo(() => {
    const out = new Set<string>();
    for (const f of mine) {
      if (f.dir === dir || !inside(f.dir, dir)) continue;
      out.add(f.dir.slice(dir === '/' ? 1 : dir.length + 1).split('/')[0]);
    }
    return [...out].sort((a, b) => a.localeCompare(b, 'fr'));
  }, [mine, dir]);
  const needle = q.trim().toLocaleLowerCase('fr');
  const list = needle ? mine.filter((f) => f.name.toLocaleLowerCase('fr').includes(needle)) : mine.filter((f) => f.dir === dir);
  const shown = files.find((f) => f.id === focus) ?? list[0];
  const crumbs = dir === '/' ? [] : dir.slice(1).split('/');
  const toggle = (f: FileEntry) => {
    setFocus(f.id);
    setOn(on.includes(f.id) ? on.filter((x) => x !== f.id) : [...on, f.id]);
  };
  const chosen = files.filter((f) => on.includes(f.id));
  const sub = (d: string) => (dir === '/' ? `/${d}` : `${dir}/${d}`);

  return (
    <BrowseBox
      title={`${t('Add')} · Player ${to} · ${tab}`}
      onClose={close}
      onSubmit={() => add()}
      chosen={chosen.length}
      sum={tc(chosen.reduce((a, f) => a + f.durMs, 0))}
      onClearChosen={() => setOn([])}
      source={
        <Dropdown
          value={server}
          options={PLAY_SERVERS.map((s) => ({ value: s.value, label: s.label, note: KIND[s.kind] }))}
          onChange={(v) => {
            setServer(v);
            setDir('/');
            setFocus(null);
          }}
        />
      }
      crumbs={crumbs}
      onCrumb={(i) => setDir(i < 0 ? '/' : `/${crumbs.slice(0, i + 1).join('/')}`)}
      q={q}
      onQ={setQ}
      onFiles={upload}
      accept="video/*,image/*,.mxf,.ts"
      ups={ups}
      onDismiss={(id) => setUps((l) => l.filter((x) => x.id !== id))}
      head={[t('Name'), t('Duration'), t('Format'), t('Size')]}
      side={
        shown && (
          <BrowseSide
            pic={<img src={PICS[shown.pic]} alt="" />}
            d={tc(shown.durMs)}
            name={shown.name}
            kv={[
              [t('Duration'), tc(shown.durMs), true],
              [t('Format'), shown.format],
              [t('Size'), size(shown.size)],
              [t('Folder'), shown.dir],
            ]}
          />
        )
      }
      label={t}
    >
      {!needle && dir !== '/' && <DirRow name=".." onOpen={() => setDir(parent(dir))} />}
      {!needle && dirs.map((d) => <DirRow key={d} name={d} count={mine.filter((f) => inside(f.dir, sub(d))).length} onOpen={() => setDir(sub(d))} />)}
      {list.map((f) => (
        <FileRow
          key={f.id}
          on={on.includes(f.id)}
          focus={shown?.id === f.id}
          thumb={<img src={PICS[f.pic]} alt="" />}
          name={f.name}
          small={needle ? f.dir : undefined}
          dur={tc(f.durMs)}
          fmt={f.format}
          size={size(f.size)}
          onClick={() => toggle(f)}
          onDoubleClick={() => add([f])}
        />
      ))}
      {!list.length && (needle || !dirs.length) && <BrowseEmpty search={!!needle} text={t(needle ? 'No file' : 'Empty folder')} />}
    </BrowseBox>
  );
}
