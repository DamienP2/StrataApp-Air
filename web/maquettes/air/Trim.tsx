// Le Retaillage de la maquette : la fenêtre commune (web/src/cols/Trim) sur un média simulé.
import { t } from '@strata/ui';
import { TrimBox } from '../../src/cols/Trim';
import { PICS } from './pics';
import { FPS, allItems, cmd, posOf, setUi, useAir } from './store';

export function Trim() {
  const trim = useAir((s) => s.trim);
  const p = useAir((s) => s.players.find((x) => x.id === trim?.player));
  const m = p && trim ? allItems(p).find((x) => x.id === trim.media) : undefined;
  if (!p || !m || !trim) return null;
  const dur = m.durMs;
  return (
    <TrimBox
      key={`${p.id}-${m.id}`}
      name={m.name}
      dur={dur}
      fps={FPS}
      inMs={m.inMs}
      outMs={m.outMs}
      start={p.cur === m.id ? m.inMs + posOf(p, performance.now()) : m.inMs}
      view={(pos) => <img src={PICS[m.pic]} alt="" draggable={false} style={{ transform: `scale(${1.04 + (pos / dur) * 0.1}) translateX(${(pos / dur - 0.5) * -3}%)` }} />}
      onApply={(a, b) => cmd.trim(p.id, m.id, a, b)}
      onClose={() => setUi({ trim: null })}
      label={t}
    />
  );
}
