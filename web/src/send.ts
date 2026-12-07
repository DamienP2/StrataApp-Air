// Envoyer des clips vers un serveur de stockage du Core (un menu des serveurs), et dire quand c'est
// fini ; les télécharger.
import { openContextMenu, t, toast, type MenuEntry } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import type { Clip } from './types';

type At = Parameters<typeof openContextMenu>[0];

export function sendClip(at: At, c: Clip) {
  return sendClips(at, [c]);
}

/** Envoyer des clips vers un serveur (un menu des serveurs, sous le bouton) : un toast au départ, un à la fin pour tous. */
export async function sendClips(at: At, clips: Clip[]) {
  // Le bouton, gardé avant d'attendre (l'événement ne le donne plus après).
  const pos = { clientX: at.clientX, clientY: at.clientY, type: at.type, currentTarget: at.currentTarget };
  let servers: { id: string; name: string }[] = [];
  try {
    servers = (await api<{ servers: { id: string; name: string }[] }>('GET', '/api/sends')).servers;
  } catch (e) {
    return toast(friendly(e), 'error');
  }
  const one = clips.length === 1 ? clips[0] : null;
  const go = async (sv: { id: string; name: string }) => {
    const server = sv.name || sv.id;
    const errs: (string | null)[] = clips.map(() => null);
    const jobs: string[][] = [];
    for (const [k, c] of clips.entries()) {
      try {
        jobs[k] = (await api<{ jobs: string[] }>('POST', `/api/clips/${c.id}/send`, { server: sv.id })).jobs;
      } catch (e) {
        errs[k] = friendly(e);
        jobs[k] = [];
      }
    }
    if (errs.every((x) => x)) return toast(one ? errs[0]! : t('{ok} of {n} sent to {server}', { ok: 0, n: clips.length, server }), 'error');
    toast(one ? t('Sending {name}…', { name: one.name }) : t('Sending {n} recordings…', { n: clips.length }));
    const left = new Set(clips.keys());
    for (const k of left) if (errs[k] || !jobs[k].length) left.delete(k);
    for (let i = 0; i < 7200 && left.size; i++) {
      await new Promise((res) => setTimeout(res, 2000));
      for (const k of [...left]) {
        try {
          const st = await Promise.all(jobs[k].map((j) => api<{ state: string; error: string | null }>('GET', `/api/sends/${encodeURIComponent(j)}`)));
          const bad = st.find((x) => x.state === 'error');
          if (bad) throw new Error(bad.error || t('The send failed'));
          if (st.every((x) => x.state === 'done')) left.delete(k);
        } catch (e) {
          errs[k] = friendly(e);
          left.delete(k);
        }
      }
    }
    const ko = errs.filter((x) => x).length;
    if (one) return ko ? toast(errs[0]!, 'error') : toast(t('{name} sent to {server}', { name: one.name, server }));
    if (ko) toast(t('{ok} of {n} sent to {server}', { ok: clips.length - ko, n: clips.length, server }), 'error');
    else toast(t('{n} recordings sent to {server}', { n: clips.length, server }));
  };
  const entries: MenuEntry[] = servers.map((sv) => ({ label: sv.name || sv.id, onClick: () => void go(sv) }));
  if (!entries.length) entries.push({ note: t('No storage server') });
  openContextMenu(pos, entries);
}

/** Le fichier `f` d'un clip, téléchargé. */
function getFile(c: Clip, f: number) {
  const a = document.createElement('a');
  a.href = `/api/clips/${encodeURIComponent(c.id)}/file?f=${f}&dl=true`;
  a.download = '';
  document.body.append(a);
  a.click();
  a.remove();
}

/** Télécharger le fichier d'un clip (un menu quand il en a plusieurs, un par codec). */
export function downloadClip(at: { clientX: number; clientY: number }, c: Clip, names: string[] = []) {
  const n = Math.max(1, c.codecs.length);
  if (n < 2) return getFile(c, 0);
  openContextMenu(
    at,
    Array.from({ length: n }, (_, f) => ({ label: names[f] || `${t('File')} ${f + 1}`, onClick: () => getFile(c, f) })),
  );
}

/**
 * Télécharger des clips, un fichier chacun, l'un après l'autre : un menu des profils présents
 * quand il y en a plusieurs (un clip sans ce profil est laissé ; un clip sans profil donne son
 * seul fichier).
 */
export function downloadClips(at: { clientX: number; clientY: number }, clips: Clip[], nameOf: (c: Clip, codec: string) => string) {
  const plain = clips.filter((c) => !c.codecs.length).map((c) => ({ c, f: 0 }));
  const byName = new Map<string, { c: Clip; f: number }[]>();
  for (const c of clips)
    c.codecs.forEach((k, f) => {
      const name = nameOf(c, k) || `${t('File')} ${f + 1}`;
      const l = byName.get(name) ?? [];
      if (!l.some((x) => x.c === c)) byName.set(name, [...l, { c, f }]);
    });
  const go = (l: { c: Clip; f: number }[]) => l.forEach(({ c, f }, k) => setTimeout(() => getFile(c, f), k * 700));
  if (byName.size < 2) return go([...plain, ...([...byName.values()][0] ?? [])]);
  openContextMenu(
    at,
    [...byName].map(([label, l]) => {
      const n = l.length + plain.length;
      return { label, side: n < clips.length ? `${n}/${clips.length}` : undefined, onClick: () => go([...plain, ...l]) };
    }),
  );
}
