// La fenêtre Ajouter (un seul code pour la maquette et l'appli) : le serveur de fichiers (ceux permis
// à Air pour la lecture), ses dossiers, une recherche, Importer (l'explorateur de fichiers) ou un
// glisser-déposer sur la fenêtre avec l'avancement de chaque envoi ; la liste et l'aperçu du choisi.
import { useRef, useState, type ReactNode } from 'react';
import { Check, ChevronRight, FilePlus2, Folder, Search, Upload, X } from 'lucide-react';
import { Empty, Modal } from '@strata/ui';

export interface UpView {
  id: number;
  name: string;
  pct: number;
  /** Fini (coche) ; une erreur (son texte). */
  done?: boolean;
  error?: string;
  busy?: boolean;
}

export function BrowseBox({
  title,
  onClose,
  onSubmit,
  chosen,
  sum,
  onClearChosen,
  source,
  crumbs,
  onCrumb,
  mid,
  q,
  onQ,
  onFiles,
  accept,
  multiple = true,
  ups,
  onDismiss,
  head,
  children,
  side,
  submit,
  label: L,
}: {
  title: string;
  onClose: () => void;
  onSubmit?: () => void;
  /** Combien sont choisis (le bouton Ajouter et la somme). */
  chosen: number;
  sum?: string;
  onClearChosen: () => void;
  /** La liste des serveurs (une liste déroulante). */
  source: ReactNode;
  /** Le chemin du dossier ouvert ; `onCrumb(-1)` : la racine. */
  crumbs?: string[];
  onCrumb?: (i: number) => void;
  /** À la place du chemin (une autre source). */
  mid?: ReactNode;
  q: string;
  onQ: (q: string) => void;
  /** Des fichiers du poste (Importer, glisser-déposer) ; absent : pas d'import. */
  onFiles?: (l: File[]) => void;
  accept?: string;
  multiple?: boolean;
  ups: UpView[];
  onDismiss: (id: number) => void;
  /** Les titres des colonnes de la liste. */
  head: [string, string, string, string];
  children: ReactNode;
  side: ReactNode;
  /** Sans bouton Ajouter (remplacer : un clic suffit). */
  submit?: boolean;
  label: (s: string) => string;
}) {
  const [dropping, setDropping] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const files = (e: React.DragEvent) => !!onFiles && e.dataTransfer.types.includes('Files');
  return (
    <Modal
      title={title}
      icon={<FilePlus2 size={16} />}
      onClose={onClose}
      onSubmit={onSubmit}
      wide
      footer={
        submit !== false && (
          <>
            {chosen > 0 && (
              <span className="ax-br-sum">
                {chosen}
                {sum && ` · ${sum}`}
                <button type="button" className="st-icon-btn ghost" title={L('Deselect')} aria-label={L('Deselect')} onClick={onClearChosen}>
                  <X size={14} />
                </button>
              </span>
            )}
            <span className="st-spacer" />
            <button type="button" className="st-btn" onClick={onClose}>
              {L('Cancel')}
            </button>
            <button type="submit" className="st-btn primary" disabled={!chosen}>
              {L('Add')}
              {chosen ? ` (${chosen})` : ''}
            </button>
          </>
        )
      }
    >
      <div
        className={`ax-br${dropping ? ' dropping' : ''}`}
        onDragEnter={(e) => files(e) && setDropping(true)}
        onDragOver={(e) => {
          if (!files(e)) return;
          e.preventDefault();
          setDropping(true);
        }}
        onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node) && setDropping(false)}
        onDrop={(e) => {
          setDropping(false);
          if (!files(e)) return;
          e.preventDefault();
          onFiles?.(Array.from(e.dataTransfer.files));
        }}
      >
        <div className="ax-br-bar">
          <div className="ax-br-srv">{source}</div>
          {mid ?? (
            <nav className="ax-crumbs">
              <button type="button" className={crumbs?.length ? '' : 'on'} onClick={() => onCrumb?.(-1)}>
                /
              </button>
              {(crumbs ?? []).map((c, i) => (
                <span key={i}>
                  <ChevronRight size={13} />
                  <button type="button" className={i === (crumbs ?? []).length - 1 ? 'on' : ''} onClick={() => onCrumb?.(i)}>
                    {c}
                  </button>
                </span>
              ))}
            </nav>
          )}
          {mid && <span className="ax-crumbs" />}
          <label className="ax-search">
            <Search size={14} />
            <input value={q} placeholder={L('Search')} spellCheck={false} onChange={(e) => onQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()} />
            {q && (
              <button type="button" className="ax-ib sm" title={L('Clear')} aria-label={L('Clear')} onClick={() => onQ('')}>
                <X size={13} />
              </button>
            )}
          </label>
          {onFiles && (
            <>
              <button type="button" className="st-btn" onClick={() => input.current?.click()}>
                <Upload size={14} />
                {L('Import')}
              </button>
              <input
                ref={input}
                type="file"
                hidden
                multiple={multiple}
                accept={accept}
                onChange={(e) => {
                  onFiles(Array.from(e.target.files ?? []));
                  e.target.value = '';
                }}
              />
            </>
          )}
        </div>
        {ups.length > 0 && (
          <div className="ax-ups" role="status">
            {ups.map((u) => (
              <div key={u.id} className={`ax-up${u.error ? ' error' : u.done ? ' done' : ''}`} title={u.error}>
                <span className="nm">{u.name}</span>
                <span className="bar">
                  <i style={{ width: `${Math.round(u.pct * 100)}%` }} />
                </span>
                <span className="pc">{u.error ?? (u.done ? <Check size={13} /> : `${Math.round(u.pct * 100)} %`)}</span>
                <button type="button" className="ax-ib sm" title={L('Close')} aria-label={L('Close')} disabled={u.busy} onClick={() => onDismiss(u.id)}>
                  <X size={13} />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="ax-br-main">
          <div className="ax-br-list" role="listbox" aria-multiselectable={multiple}>
            {dropping && (
              <div className="ax-drop">
                <Upload size={22} />
              </div>
            )}
            <div className="ax-br-head">
              <span />
              {head.map((h, i) => (
                <span key={i}>{h}</span>
              ))}
            </div>
            {children}
          </div>
          <aside className="ax-br-side">{side}</aside>
        </div>
      </div>
    </Modal>
  );
}

/** Un dossier (`..` : le dossier parent). */
export function DirRow({ name, count, onOpen }: { name: string; count?: number; onOpen: () => void }) {
  return (
    <button type="button" className="ax-br-row dir" onClick={onOpen}>
      <span />
      <span className="nm">
        <Folder size={16} />
        {name}
      </span>
      <span />
      <span />
      <span className="sz">{count ?? ''}</span>
    </button>
  );
}

/** Un fichier (ou un média) : case, vignette, nom, durée, format, taille. */
export function FileRow({ on, focus, thumb, thumbClass = '', name, small, smallBad, dur, fmt, size, disabled, onClick, onDoubleClick, className = '' }: { on: boolean; focus: boolean; thumb: ReactNode; thumbClass?: string; name: string; small?: ReactNode; smallBad?: boolean; dur?: ReactNode; fmt?: ReactNode; size?: ReactNode; disabled?: boolean; onClick: () => void; onDoubleClick?: () => void; className?: string }) {
  return (
    <button type="button" role="option" aria-selected={on} className={`ax-br-row${on ? ' on' : ''}${focus ? ' focus' : ''} ${className}`} disabled={disabled} onClick={onClick} onDoubleClick={onDoubleClick}>
      <span className="box">{on && <Check size={12} strokeWidth={3} />}</span>
      <span className="nm">
        <span className={`th ${thumbClass}`}>{thumb}</span>
        <span className="t">
          {name}
          {small && <small className={smallBad ? 'bad' : ''}>{small}</small>}
        </span>
      </span>
      <span className="mono">{dur}</span>
      <span className="fmt">{fmt}</span>
      <span className="sz">{size}</span>
    </button>
  );
}

/** Rien à montrer : la recherche, un dossier vide. */
export const BrowseEmpty = ({ search, text }: { search: boolean; text: string }) => <Empty icon={search ? Search : Folder} text={text} />;

/** L'aperçu du fichier choisi : son image, son nom, ce qu'il est. */
export function BrowseSide({ pic, picClass = '', d, name, kv }: { pic: ReactNode; picClass?: string; d?: string; name: string; kv: [string, ReactNode, boolean?][] }) {
  return (
    <>
      <div className={`pv ${picClass}`}>
        {pic}
        {d && <span className="d">{d}</span>}
      </div>
      <h3>{name}</h3>
      <div className="air-cl-kv">
        {kv.map(([k, v, mono]) => (
          <Kv key={k} k={k} v={v} mono={mono} />
        ))}
      </div>
    </>
  );
}

const Kv = ({ k, v, mono }: { k: string; v: ReactNode; mono?: boolean }) => (
  <>
    <span>{k}</span>
    <b className={mono ? 'mono' : undefined}>{v}</b>
  </>
);
