/**
 * The market's ONE model card: the HuggingFace search anatomy every view now
 * shares — chevron · logo · model · use-case tags · badges · byline · right-
 * pinned count, an optional source-site cap and a collapsible body.
 *
 * Body content is the caller's: the Hub views put `RepoVersions` (the
 * quant ladder plus per-size downloads and the drafter / projector dialog)
 * inside, while the engine catalog puts its own size rows there. The header
 * is what has to read the same everywhere, so a repo never changes shape
 * between tabs.
 */
import React from 'react';
import { ChevronDown, ChevronRight, ExternalLink } from 'lucide-react';
import { useI18n } from '../../i18n/I18nContext';
import { ModelFamilyLogo } from '../../components/ModelFamilyLogo';
import { InfoTip } from '../../components/InfoTip';
import { ICON_SIZE } from '../../lib/icon-size';

export interface ModelCardProps {
  repo: string;
  title: string;
  /** Use-case tags (the `CatTag` outline badges). */
  tags?: React.ReactNode;
  /** Extra facts beside the tags (gated flag, engine compat, catalog kind). */
  badges?: React.ReactNode;
  /** The quiet middle field: owner / vendor copy / catalog family name. */
  byline?: React.ReactNode;
  /** Optional run attribute shown as a help icon, not as header text: the
   *  layout / required-parts sentence is too long for the title row. */
  infoTip?: string;
  /** The right-pinned figures (downloads · likes, size range, …). */
  meta?: React.ReactNode;
  /** The model's page on the OFFICIAL hub (never the mirror), when it has one. */
  hubUrl?: string;
  /** Tooltip for the whole header (a long identity the row cannot print). */
  titleAttr?: string;
  open: boolean;
  onToggle: () => void;
  children?: React.ReactNode;
}

export const ModelCard: React.FC<ModelCardProps> = ({
  repo,
  title,
  tags,
  badges,
  byline,
  infoTip,
  meta,
  hubUrl,
  titleAttr,
  open,
  onToggle,
  children,
}) => {
  const { t } = useI18n();
  return (
    <div className={`form-section form-section-card${open ? ' is-open' : ' form-section-card-closed'}`}>
      {/* The source-site link sits BESIDE the toggle, not inside it: an anchor
          nested in a button is invalid interactive content and the click would
          fold the row on its way to the browser. */}
      <div className="catalog-family-head-wrap">
        <button
          type="button"
          className="form-section-toggle catalog-family-head"
          aria-expanded={open}
          onClick={onToggle}
          title={titleAttr}
        >
          <span className="catalog-chevron" data-open={open ? 'true' : 'false'}>
            {open ? <ChevronDown size={ICON_SIZE['sm']} aria-hidden /> : <ChevronRight size={ICON_SIZE['sm']} aria-hidden />}
          </span>
          <ModelFamilyLogo name={title} repo={repo} size={36} />
          <span className="catalog-family-title">{title}</span>
          {tags && <span className="catalog-use-tags">{tags}</span>}
          {badges}
          {byline && <span className="catalog-family-by">{byline}</span>}
          {meta && <span className="catalog-family-count">{meta}</span>}
        </button>
        {infoTip && (
          <span className="catalog-family-head-info">
            <InfoTip text={infoTip} />
          </span>
        )}
        {hubUrl && (
          <a
            className="catalog-family-source"
            href={hubUrl}
            target="_blank"
            rel="noopener noreferrer"
            title={t('localModels.openOnHub')}
            aria-label={t('localModels.openOnHub')}
          >
            <ExternalLink size={ICON_SIZE['sm']} aria-hidden />
          </a>
        )}
      </div>
      {open && (
        <div className="form-section-card-body catalog-family-body">
          {children}
        </div>
      )}
    </div>
  );
};
