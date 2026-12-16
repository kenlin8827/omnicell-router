import React from 'react';

/**
 * The one quant-row anatomy shared by the Hub ladder (`RepoVersions`) and the
 * engine catalogs (`CatalogTab`): bit class · name + badges + filename · size ·
 * speed · that size's own action. The callers own the DATA and the action cell;
 * this component owns the grid and the classes, so the two market families
 * cannot drift into two table shapes.
 */
export interface QuantRowProps {
  /** Formatted precision (`4-bit`), or null for the em dash. */
  bits: string | null;
  /** Quant code / catalog size id — the row's primary label. */
  name: React.ReactNode;
  /** Badges beside the name (best, vision, shards, RAM). */
  badges?: React.ReactNode;
  /** The concrete filename, dim and mono. */
  file?: string;
  /** Extra full-width lines under the name (the details toggle). */
  details?: React.ReactNode;
  size: string;
  sizeTitle?: string;
  speed: string;
  speedTitle?: string;
  speedTone?: 'smooth' | 'run' | 'slow' | 'none';
  title?: string;
  /** Download / progress controls; progress replaces the button in place. */
  action: React.ReactNode;
  /** Engine rows carry more badges, so they wrap inside the ident column. */
  wrapIdent?: boolean;
}

export const QuantRow: React.FC<QuantRowProps> = ({
  bits,
  name,
  badges,
  file,
  details,
  size,
  sizeTitle,
  speed,
  speedTitle,
  speedTone = 'none',
  title,
  action,
  wrapIdent,
}) => (
  <div className="hf-quant-row" title={title}>
    <span className="hf-quant-bits">{bits ?? '—'}</span>
    <div className="hf-quant-ident" style={wrapIdent ? { flexWrap: 'wrap', rowGap: 2 } : undefined}>
      <span className="hf-quant-name">{name}</span>
      {badges}
      {file && <span className="hf-quant-file">{file}</span>}
      {details}
    </div>
    <span className="hf-quant-size" title={sizeTitle}>{size}</span>
    <span className="hf-quant-speed" title={speedTitle}>
      <span className="hf-quant-dot" data-tone={speedTone} />
      <span>{speed}</span>
    </span>
    <div className="hf-quant-action" style={{ flexWrap: 'wrap', gap: 8 }}>{action}</div>
  </div>
);
