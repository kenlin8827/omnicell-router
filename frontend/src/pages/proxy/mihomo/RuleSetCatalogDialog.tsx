import React, { useMemo, useState } from 'react';
import { Eye, LayoutGrid, List, RefreshCw } from 'lucide-react';
import { Dialog } from '../../../components/Dialog';
import { SegGroup } from '../../../components/SegGroup';
import { type MihomoRuleCatalogEntry } from '../../../lib/api';
import { ICON_SIZE } from '../../../lib/icon-size';
import { SPIN, formatSize } from './shared';
import { useMihomoPanel } from './context';

type CatalogFilter = 'all' | 'featured' | 'domain' | 'ipcidr' | 'classical';
type CatalogView = 'list' | 'card';

const CATALOG_PAGE = 100;
const VIEW_STORAGE_KEY = 'ocr_mihomo_rule_catalog_view';

const loadCatalogView = (): CatalogView => {
  try {
    return localStorage.getItem(VIEW_STORAGE_KEY) === 'card' ? 'card' : 'list';
  } catch {
    return 'list';
  }
};

const saveCatalogView = (view: CatalogView) => {
  try {
    localStorage.setItem(VIEW_STORAGE_KEY, view);
  } catch {
    // Storage can be unavailable (private mode); the view just won't persist.
  }
};

/** Catalog picker for MetaCubeX rule-set providers: filter, search, multi-pick
 *  and optional sync-after-add, switchable between the dense list (default)
 *  and a two-column card grid. */
export const RuleSetCatalogDialog: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const {
    t, coreReady, ruleProviders, ruleCatalog, ruleCatalogMeta, ruleSetRoute,
    refreshRuleProviderCatalog, ruleCatalogRefreshing, addCatalogRuleProviders,
    openCatalogRuleSetContent,
  } = useMihomoPanel();

  const [filter, setFilter] = useState<CatalogFilter>('all');
  const [query, setQuery] = useState('');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [view, setView] = useState<CatalogView>(loadCatalogView);

  const routeNeedsCore = ruleSetRoute === 'node' && !coreReady;
  const catalogIds = useMemo(() => new Set(ruleProviders.map(p => p.id)), [ruleProviders]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return ruleCatalog.filter(entry => {
      if (filter === 'featured' && !entry.featured) return false;
      if (filter !== 'all' && filter !== 'featured' && entry.behavior !== filter) return false;
      if (!q) return true;
      return entry.id.toLowerCase().includes(q) || entry.name.toLowerCase().includes(q);
    });
  }, [ruleCatalog, filter, query]);

  const shown = visible.slice(0, CATALOG_PAGE);
  const pickedNew = ruleCatalog.filter(entry => picked.has(entry.id) && !catalogIds.has(entry.id));

  const togglePick = (id: string) => {
    setPicked(prev => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const changeView = (next: CatalogView) => {
    setView(next);
    saveCatalogView(next);
  };

  const submit = async (andSync: boolean) => {
    if (pickedNew.length === 0) return;
    setBusy(true);
    try {
      const { addedCount, failedCount } = await addCatalogRuleProviders(pickedNew, andSync);
      if (addedCount > 0 && failedCount === 0) onClose();
    } finally {
      setBusy(false);
    }
  };

  const renderBadges = (entry: MihomoRuleCatalogEntry, added: boolean) => (
    <>
      {entry.featured && <span className="badge badge-primary">{t('proxy.ruleSetCatalogFeatured')}</span>}
      <span className="badge">{entry.behavior}</span>
      <span className="badge">{entry.format}</span>
      {added && <span className="badge">{t('proxy.ruleSetAdded')}</span>}
    </>
  );

  const renderPreviewButton = (entry: MihomoRuleCatalogEntry) => {
    const localExists = ruleProviders.some(p => p.id === entry.id && p.url === entry.url && p.format === entry.format && p.exists);
    const previewDisabled = routeNeedsCore && !localExists;
    return (
      <button
        type="button"
        className="btn btn-sm"
        style={{ flexShrink: 0 }}
        disabled={previewDisabled}
        title={previewDisabled ? t('proxy.geoSyncNodeNeedsCore') : t('proxy.ruleSetView')}
        aria-label={`${t('proxy.ruleSetView')} ${entry.id}`}
        onClick={() => openCatalogRuleSetContent(entry)}
      >
        <Eye size={ICON_SIZE['xs']} />
      </button>
    );
  };

  return (
    <Dialog
      title={t('proxy.ruleSetAddCatalog')}
      subtitle={<span>{t('proxy.ruleSetCatalogHint')}</span>}
      onClose={onClose}
      closeLabel={t('common.close')}
      width={720}
      footerRight={
        <>
          <button className="btn" onClick={onClose}>{t('common.cancel')}</button>
          <button
            className="btn"
            disabled={busy || pickedNew.length === 0}
            onClick={() => void submit(false)}
          >
            {t('proxy.ruleSetCatalogConfirm', { n: pickedNew.length })}
          </button>
          <button
            className="btn btn-primary"
            disabled={busy || pickedNew.length === 0 || routeNeedsCore}
            title={routeNeedsCore ? t('proxy.geoSyncNodeNeedsCore') : undefined}
            onClick={() => void submit(true)}
          >
            {t('proxy.ruleSetCatalogConfirmAndSync', { n: pickedNew.length })}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px', flexWrap: 'wrap' }}>
          <SegGroup
            size="sm"
            value={filter}
            onChange={v => setFilter(v as CatalogFilter)}
            options={[
              { value: 'all', label: t('proxy.ruleSetCatalogAll') },
              { value: 'featured', label: t('proxy.ruleSetCatalogFeatured') },
              { value: 'domain', label: 'domain' },
              { value: 'ipcidr', label: 'ipcidr' },
              { value: 'classical', label: 'classical' },
            ]}
          />
          <div style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
            <SegGroup
              size="sm"
              value={view}
              onChange={v => changeView(v as CatalogView)}
              options={[
                { value: 'list', label: t('proxy.ruleSetCatalogViewList'), icon: <List size={ICON_SIZE['sm']} /> },
                { value: 'card', label: t('proxy.ruleSetCatalogViewCard'), icon: <LayoutGrid size={ICON_SIZE['sm']} /> },
              ]}
            />
            <button
              className="btn btn-sm"
              disabled={ruleCatalogRefreshing || routeNeedsCore}
              title={routeNeedsCore ? t('proxy.geoSyncNodeNeedsCore') : undefined}
              onClick={() => void refreshRuleProviderCatalog(ruleSetRoute)}
            >
              <RefreshCw size={ICON_SIZE['sm']} style={ruleCatalogRefreshing ? SPIN : undefined} />
              <span>{t('common.refresh')}</span>
            </button>
          </div>
        </div>
        <input
          className="input"
          style={{ width: '100%' }}
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder={t('proxy.ruleSetCatalogSearch')}
        />
        {ruleCatalogMeta && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            <span>
              {t('proxy.ruleSetCatalogMeta', {
                total: ruleCatalogMeta.total,
                source: t(ruleCatalogMeta.source === 'cache'
                  ? 'proxy.ruleSetCatalogSourceCache'
                  : 'proxy.ruleSetCatalogSourceBuiltin'),
              })}
            </span>
            {ruleCatalogRefreshing && <span>{t('proxy.ruleSetCatalogRefreshing')}</span>}
            {ruleCatalogMeta.error && !ruleCatalogRefreshing && (
              <span style={{ color: 'var(--accent-amber)' }}>{t('proxy.ruleSetCatalogRefreshFailed')}</span>
            )}
            {ruleCatalogMeta.stale && !ruleCatalogRefreshing && !ruleCatalogMeta.error && (
              <span className="badge badge-warning">{t('proxy.geoStale')}</span>
            )}
          </div>
        )}
        {visible.length > shown.length && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
            {t('proxy.ruleSetCatalogTruncated', { shown: shown.length, total: visible.length })}
          </div>
        )}
        {shown.length === 0 ? (
          <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-dim)' }}>{t('common.noResults')}</div>
        ) : view === 'card' ? (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))',
              gap: '8px',
              maxHeight: '44vh',
              overflowY: 'auto',
              padding: '4px',
            }}
          >
            {shown.map(entry => {
              const added = catalogIds.has(entry.id);
              const isPicked = picked.has(entry.id);
              return (
                <div
                  key={entry.id}
                  style={{
                    display: 'flex',
                    alignItems: 'flex-start',
                    gap: '6px',
                    padding: '8px 10px',
                    borderRadius: 8,
                    border: '1px solid var(--card-border)',
                    background: isPicked ? 'color-mix(in srgb, var(--accent) 10%, var(--card-bg))' : 'var(--card-bg)',
                    opacity: added ? 0.65 : 1,
                  }}
                >
                  <label
                    style={{
                      display: 'flex',
                      alignItems: 'flex-start',
                      gap: '8px',
                      flex: 1,
                      minWidth: 0,
                      cursor: added ? 'default' : 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      disabled={added}
                      checked={added || isPicked}
                      onChange={() => togglePick(entry.id)}
                      style={{ accentColor: 'var(--accent)', margin: '2px 0 0' }}
                    />
                    <span style={{ display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0, flex: 1 }}>
                      <span
                        title={entry.name || entry.id}
                        style={{
                          fontSize: 'var(--text-sm)',
                          fontWeight: 'var(--font-semibold)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {entry.name || entry.id}
                      </span>
                      <span
                        title={entry.id}
                        style={{
                          fontFamily: 'var(--font-mono)',
                          fontSize: 'var(--text-xs)',
                          color: 'var(--text-dim)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {entry.id}
                      </span>
                      <span style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap', marginTop: 2 }}>
                        {typeof entry.size === 'number' && (
                          <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{formatSize(entry.size)}</span>
                        )}
                        {renderBadges(entry, added)}
                      </span>
                    </span>
                  </label>
                  {renderPreviewButton(entry)}
                </div>
              );
            })}
          </div>
        ) : (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              gap: '2px',
              maxHeight: '44vh',
              overflowY: 'auto',
              border: '1px solid var(--card-border)',
              borderRadius: 8,
              padding: '6px',
            }}
          >
            {shown.map(entry => {
              const added = catalogIds.has(entry.id);
              const isPicked = picked.has(entry.id);
              return (
                <div
                  key={entry.id}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: '6px',
                    padding: '4px 8px',
                    borderRadius: 6,
                    opacity: added ? 0.65 : 1,
                    background: isPicked ? 'color-mix(in srgb, var(--accent) 10%, transparent)' : undefined,
                  }}
                >
                  <label
                    style={{
                      display: 'grid',
                      gridTemplateColumns: '20px 1fr auto',
                      gap: '8px',
                      alignItems: 'center',
                      flex: 1,
                      minWidth: 0,
                      cursor: added ? 'default' : 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      disabled={added}
                      checked={added || isPicked}
                      onChange={() => togglePick(entry.id)}
                      style={{ accentColor: 'var(--accent)', margin: 0 }}
                    />
                    <span style={{ display: 'flex', flexDirection: 'column', gap: '2px', minWidth: 0 }}>
                      <span
                        style={{
                          fontSize: 'var(--text-sm)',
                          fontWeight: 'var(--font-semibold)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                      >
                        {entry.name || entry.id}
                      </span>
                      <span style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                        {entry.id}
                      </span>
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      {typeof entry.size === 'number' && (
                        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{formatSize(entry.size)}</span>
                      )}
                      {renderBadges(entry, added)}
                    </span>
                  </label>
                  {renderPreviewButton(entry)}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </Dialog>
  );
};
