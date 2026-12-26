// Les erreurs du serveur (texte court en anglais) dans la langue de l'interface.
import { alertDialog, t, toast } from '@strata/ui';
import { ApiError } from './api';

export function friendly(e: unknown): string {
  if (e instanceof ApiError && e.status === 0) return t('The server does not answer');
  const m = (e as Error)?.message ?? String(e);
  const held = /^this channel is controlled by (.+)$/s.exec(m);
  if (held) return t('This channel is controlled by {name}', { name: held[1] });
  return t(m.charAt(0).toUpperCase() + m.slice(1));
}

/** Une erreur dite à la personne : un fichier qu'Air ne lira pas en avertissement, le reste en bandeau. */
export function report(e: unknown) {
  if (e instanceof ApiError && e.status === 415) {
    const m = e.message;
    const notVideo = m.startsWith('this is not a video file');
    const detail = m.replace(/^this codec cannot be read:?\s*/, '').replace(/^this is not a video file\s*/, '').trim();
    const what = notVideo ? t('This is not a video file') : t('This codec cannot be read');
    void alertDialog({ title: t('Not added to the playlist'), message: detail ? `${what} : ${detail}` : what });
    return;
  }
  toast(friendly(e), 'error');
}
