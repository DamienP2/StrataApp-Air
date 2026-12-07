// Envoyer un clip vers un serveur de stockage du Core (un menu des serveurs), et dire quand c'est fini.
import { openContextMenu, t, toast, type MenuEntry } from '@strata/ui';
import { api } from './api';
import { friendly } from './errors';
import type { Clip } from './types';

export async function sendClip(at: { clientX: number; clientY: number }, c: Clip) {
  let servers: { id: string; name: string }[] = [];
  try {
    servers = (await api<{ servers: { id: string; name: string }[] }>('GET', '/api/sends')).servers;
  } catch (e) {
    return toast(friendly(e), 'error');
  }
  const go = async (sv: { id: string; name: string }) => {
    try {
      const { jobs } = await api<{ jobs: string[] }>('POST', `/api/clips/${c.id}/send`, { server: sv.id });
      toast(t('Sending {name}…', { name: c.name }));
      for (let k = 0; k < 7200; k++) {
        await new Promise((res) => setTimeout(res, 2000));
        const st = await Promise.all(jobs.map((j) => api<{ state: string; error: string | null }>('GET', `/api/sends/${encodeURIComponent(j)}`)));
        const bad = st.find((x) => x.state === 'error');
        if (bad) throw new Error(bad.error || t('The send failed'));
        if (st.every((x) => x.state === 'done')) return toast(t('{name} sent to {server}', { name: c.name, server: sv.name }));
      }
    } catch (e) {
      toast(friendly(e), 'error');
    }
  };
  const entries: MenuEntry[] = servers.map((sv) => ({ label: sv.name || sv.id, onClick: () => void go(sv) }));
  if (!entries.length) entries.push({ note: t('No storage server') });
  openContextMenu(at, entries);
}

/** Télécharger le fichier d'un clip (un menu quand il en a plusieurs, un par codec). */
export function downloadClip(at: { clientX: number; clientY: number }, c: Clip, names: string[] = []) {
  const get = (f: number) => {
    const a = document.createElement('a');
    a.href = `/api/clips/${encodeURIComponent(c.id)}/file?f=${f}&dl=true`;
    a.download = '';
    document.body.append(a);
    a.click();
    a.remove();
  };
  const n = Math.max(1, c.codecs.length);
  if (n < 2) return get(0);
  openContextMenu(
    at,
    Array.from({ length: n }, (_, f) => ({ label: names[f] || `${t('File')} ${f + 1}`, onClick: () => get(f) })),
  );
}
