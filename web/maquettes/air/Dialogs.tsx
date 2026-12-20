// Ajouter des fichiers à une playlist : on parcourt les serveurs de fichiers permis à Air pour la
// lecture (pas ceux de l'enregistrement), ou on envoie des fichiers du poste (Importer : l'explorateur
// de fichiers ; ou un glisser-déposer sur la fenêtre), chacun avec son avancement (simulé ici).
import { useMemo, useRef, useState } from 'react';
import { Check, ChevronRight, FilePlus2, Folder, Search, Upload, X } from 'lucide-react';
import { Dropdown, Empty, Modal } from '@strata/ui';
import { PICS } from './pics';
import { PLAY_SERVERS, cmd, setUi, size, tc, useAir, type FileEntry } from './store';

const KIND: Record<string, string> = { smb: 'SMB', nfs: 'NFS', sftp: 'SFTP', webdav: 'WebDAV', dir: 'Dossier' };
const parent = (d: string) => (d === '/' ? '/' : d.slice(0, d.lastIndexOf('/')) || '/');
const inside = (d: string, root: string) => root === '/' || d === root || d.startsWith(`${root}/`);

export function Browse() {
  const to = useAir((s) => s.importTo);
  if (!to) return null;
  return <BrowseBox to={to} />;
}

function BrowseBox({ to }: { to: string }) {
  const files = useAir((s) => s.files);
  const tab = useAir((s) => {
    const p = s.players.find((x) => x.id === to);
    return p?.tabs.find((t) => t.id === p.tab)?.name ?? '';
  });
  const [server, setServer] = useState(PLAY_SERVERS[0].value);
  const [dir, setDir] = useState('/');
  const [q, setQ] = useState('');
  const [on, setOn] = useState<number[]>([]);
  const [focus, setFocus] = useState<number | null>(null);
  const [ups, setUps] = useState<{ id: number; name: string; pct: number; error?: string }[]>([]);
  const [dropping, setDropping] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const close = () => setUi({ importTo: null });
  // Depuis le poste : l'envoi est simulé (une seconde et demie), puis le fichier va dans la playlist.
  const upload = (list: File[]) => {
    for (const f of list) {
      const id = Math.random();
      const video = /\.(mxf|mov|mp4|m4v|ts|mts|mpg|mkv|avi|webm|jpe?g|png)$/i.test(f.name);
      setUps((u) => [...u, { id, name: f.name, pct: 0, error: video ? undefined : 'Pas une vidéo' }]);
      if (!video) continue;
      const t0 = performance.now();
      const tick = setInterval(() => {
        const pct = Math.min(1, (performance.now() - t0) / 1500);
        setUps((u) => u.map((x) => (x.id === id ? { ...x, pct } : x)));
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
  // Les sous-dossiers directs du dossier ouvert (ceux qui ne contiennent que des sous-dossiers aussi).
  const dirs = useMemo(() => {
    const out = new Set<string>();
    for (const f of mine) {
      if (f.dir === dir || !inside(f.dir, dir)) continue;
      const rest = f.dir.slice(dir === '/' ? 1 : dir.length + 1);
      out.add(rest.split('/')[0]);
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
  const total = chosen.reduce((a, f) => a + f.durMs, 0);

  return (
    <Modal
      title={`Ajouter · Player ${to} · ${tab}`}
      icon={<FilePlus2 size={16} />}
      onClose={close}
      onSubmit={() => add()}
      wide
      footer={
        <>
          {chosen.length > 0 && (
            <span className="mq-br-sum">
              {chosen.length} · {tc(total)}
              <button type="button" className="st-icon-btn ghost" title="Vider" onClick={() => setOn([])}>
                <X size={14} />
              </button>
            </span>
          )}
          <span className="st-spacer" />
          <button type="button" className="st-btn" onClick={close}>
            Annuler
          </button>
          <button type="submit" className="st-btn primary" disabled={!chosen.length}>
            Ajouter{chosen.length ? ` (${chosen.length})` : ''}
          </button>
        </>
      }
    >
      <div
        className={`mq-br${dropping ? ' dropping' : ''}`}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes('Files')) return;
          e.preventDefault();
          setDropping(true);
        }}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDropping(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDropping(false);
          upload(Array.from(e.dataTransfer.files));
        }}
      >
        <div className="mq-br-bar">
          <div className="mq-br-srv">
            <Dropdown
              value={server}
              options={PLAY_SERVERS.map((s) => ({ value: s.value, label: s.label, note: KIND[s.kind] }))}
              onChange={(v) => {
                setServer(v);
                setDir('/');
                setFocus(null);
              }}
            />
          </div>
          <nav className="mq-crumbs">
            <button type="button" className={crumbs.length ? '' : 'on'} onClick={() => setDir('/')}>
              /
            </button>
            {crumbs.map((c, i) => (
              <span key={i}>
                <ChevronRight size={13} />
                <button type="button" className={i === crumbs.length - 1 ? 'on' : ''} onClick={() => setDir(`/${crumbs.slice(0, i + 1).join('/')}`)}>
                  {c}
                </button>
              </span>
            ))}
          </nav>
          <label className="mq-search">
            <Search size={14} />
            <input value={q} placeholder="Rechercher" spellCheck={false} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()} />
            {q && (
              <button type="button" className="mq-ib sm" title="Effacer" onClick={() => setQ('')}>
                <X size={13} />
              </button>
            )}
          </label>
          <button type="button" className="st-btn" onClick={() => input.current?.click()}>
            <Upload size={14} />
            Importer
          </button>
          <input
            ref={input}
            type="file"
            hidden
            multiple
            accept="video/*,image/*,.mxf,.ts"
            onChange={(e) => {
              upload(Array.from(e.target.files ?? []));
              e.target.value = '';
            }}
          />
        </div>
        {ups.length > 0 && (
          <div className="mq-ups">
            {ups.map((u) => (
              <div key={u.id} className={`mq-up${u.error ? ' error' : u.pct >= 1 ? ' done' : ''}`}>
                <span className="nm">{u.name}</span>
                <span className="bar">
                  <i style={{ width: `${Math.round(u.pct * 100)}%` }} />
                </span>
                <span className="pc">{u.error ?? (u.pct >= 1 ? <Check size={13} /> : `${Math.round(u.pct * 100)} %`)}</span>
                <button type="button" className="mq-ib sm" title="Fermer" onClick={() => setUps((l) => l.filter((x) => x.id !== u.id))}>
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="mq-br-main">
          <div className="mq-br-list" role="listbox" aria-multiselectable>
            {dropping && (
              <div className="mq-drop">
                <Upload size={22} />
              </div>
            )}
            <div className="mq-br-head">
              <span />
              <span>Nom</span>
              <span>Durée</span>
              <span>Format</span>
              <span>Taille</span>
            </div>
            {!needle && dir !== '/' && (
              <button type="button" className="mq-br-row dir" onClick={() => setDir(parent(dir))}>
                <span />
                <span className="nm">
                  <Folder size={16} />
                  ..
                </span>
              </button>
            )}
            {!needle &&
              dirs.map((d) => (
                <button key={d} type="button" className="mq-br-row dir" onClick={() => setDir(dir === '/' ? `/${d}` : `${dir}/${d}`)}>
                  <span />
                  <span className="nm">
                    <Folder size={16} />
                    {d}
                  </span>
                  <span />
                  <span />
                  <span className="sz">{mine.filter((f) => inside(f.dir, dir === '/' ? `/${d}` : `${dir}/${d}`)).length}</span>
                </button>
              ))}
            {list.map((f) => {
              const sel = on.includes(f.id);
              return (
                <button
                  key={f.id}
                  type="button"
                  role="option"
                  aria-selected={sel}
                  className={`mq-br-row${sel ? ' on' : ''}${shown?.id === f.id ? ' focus' : ''}`}
                  onClick={() => toggle(f)}
                  onDoubleClick={() => add([f])}
                >
                  <span className="box">{sel && <Check size={12} strokeWidth={3} />}</span>
                  <span className="nm">
                    <span className="th">
                      <img src={PICS[f.pic]} alt="" />
                    </span>
                    <span className="t">
                      {f.name}
                      {needle && <small>{f.dir}</small>}
                    </span>
                  </span>
                  <span className="mono">{tc(f.durMs)}</span>
                  <span className="fmt">{f.format}</span>
                  <span className="sz">{size(f.size)}</span>
                </button>
              );
            })}
            {!list.length && (needle || !dirs.length) && <Empty icon={needle ? Search : Folder} text={needle ? 'Aucun fichier' : 'Dossier vide'} />}
          </div>
          <aside className="mq-br-side">
            {shown ? (
              <>
                <div className="pv">
                  <img src={PICS[shown.pic]} alt="" />
                  <span className="d">{tc(shown.durMs)}</span>
                </div>
                <h3>{shown.name}</h3>
                <div className="air-cl-kv">
                  <span>Durée</span>
                  <b className="mono">{tc(shown.durMs)}</b>
                  <span>Format</span>
                  <b>{shown.format}</b>
                  <span>Taille</span>
                  <b>{size(shown.size)}</b>
                  <span>Dossier</span>
                  <b>{shown.dir}</b>
                </div>
              </>
            ) : null}
          </aside>
        </div>
      </div>
    </Modal>
  );
}
