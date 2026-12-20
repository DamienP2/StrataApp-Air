// Le Retaillage d'un élément de playlist dans l'appli : la fenêtre commune (cols/Trim, celle de la
// maquette) sur la copie légère du clip (son image à la position, lue dans la fenêtre au volume du
// casque) ; la vignette en attendant qu'elle soit prête.
import { useEffect, useRef, useState } from 'react';
import { t } from '@strata/ui';
import { api } from './api';
import { TrimBox } from './cols/Trim';
import { onPhones, phones } from './live';
import { seekVideo } from './scrub';
import type { Clip, Item } from './types';

/** L'image du clip à `pos` ; en lecture, la copie légère lue. */
function ProxyView({ clip, pos, playing }: { clip: string; pos: number; playing: boolean }) {
  const v = useRef<HTMLVideoElement>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let gone = false;
    let h = 0;
    const ask = () =>
      api<{ ready: boolean; error: string | null; recording: boolean }>('GET', `/api/clips/${clip}/proxy`)
        .then((p) => {
          if (gone) return;
          if (p.ready) setReady(true);
          else if (!p.error && !p.recording) h = window.setTimeout(ask, 1000);
        })
        .catch(() => undefined);
    void ask();
    return () => {
      gone = true;
      clearTimeout(h);
    };
  }, [clip]);
  useEffect(() => onPhones((x) => v.current && (v.current.volume = x)), []);
  useEffect(() => {
    const e = v.current;
    if (!e) return;
    if (playing) {
      if (Math.abs(e.currentTime * 1000 - pos) > 250) e.currentTime = pos / 1000;
      e.volume = phones();
      void e.play().catch(() => undefined);
    } else {
      e.pause();
      seekVideo(e, pos);
    }
    // En lecture : la vidéo avance seule (relancée au départ seulement).
  }, [playing, playing ? 0 : pos, ready]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <img src={`/api/clips/${clip}/thumb.jpg`} alt="" draggable={false} onError={(e) => (e.currentTarget.style.visibility = 'hidden')} />
      {ready && <video ref={v} src={`/api/clips/${clip}/proxy.mp4`} preload="auto" playsInline onLoadedData={(e) => seekVideo(e.currentTarget, pos)} />}
    </>
  );
}

/** Le Retaillage de `item` (IN, OUT) ; `start` : où l'ouvrir (la position du player s'il le lit). */
export function TrimItem({ item, clip, fps, start, onSave, onClose }: { item: Item; clip?: Clip; fps: number; start?: number; onSave: (inMs: number | null, outMs: number | null) => void; onClose: () => void }) {
  const dur = item.durMs || clip?.durMs || 0;
  return (
    <TrimBox
      name={item.name || item.clipName}
      dur={dur}
      fps={fps}
      inMs={item.inMs ?? 0}
      outMs={item.outMs}
      start={start ?? item.inMs ?? 0}
      view={(pos, playing) => <ProxyView clip={item.clip} pos={pos} playing={playing} />}
      onApply={(a, b) => onSave(a > 0 ? Math.round(a) : null, b == null ? null : Math.round(b))}
      onClose={onClose}
      label={t}
    />
  );
}
