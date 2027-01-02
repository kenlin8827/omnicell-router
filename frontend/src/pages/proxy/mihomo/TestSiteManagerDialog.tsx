import React, { useState } from 'react';
import { Check, Pencil, Plus, Trash2, X } from 'lucide-react';
import { Dialog } from '../../../components/Dialog';
import { useI18n } from '../../../i18n/I18nContext';
import { ICON_SIZE } from '../../../lib/icon-size';
import {
  DEFAULT_TEST_PRESET_IDS, EndpointLogo, TEST_URL_PRESETS, allTestSites, endpointHost, newCustomTestSiteId,
  normalizeTestSiteUrl, type CustomTestSite, type TestSite,
} from './shared';

type Props = {
  /** Ticked site ids when the manager opened (built-in presets + custom). */
  visibleIds: string[];
  /** Operator-defined sites persisted in this browser. */
  customSites: CustomTestSite[];
  onClose: () => void;
  /** Commit the ticked ids and the edited custom roster together. */
  onSave: (visibleIds: string[], customSites: CustomTestSite[]) => void;
};

/** Which sites the endpoint probe shows, and the operator's own additions.
 *  A compact checklist rather than a card grid: the probe dialog's cards carry
 *  a status and an action, while here the only control is a tick — cards would
 *  spend a card's worth of space on one checkbox and hide half the roster
 *  behind a scroll. Two columns keep the whole built-in catalogue on screen. */
export const TestSiteManagerDialog: React.FC<Props> = ({ visibleIds, customSites, onClose, onSave }) => {
  const { t } = useI18n();
  const [selected, setSelected] = useState<string[]>(() => [...visibleIds]);
  const [custom, setCustom] = useState<CustomTestSite[]>(() => customSites.map(site => ({ ...site })));
  const [newLabel, setNewLabel] = useState('');
  const [newUrl, setNewUrl] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editUrl, setEditUrl] = useState('');
  const [editError, setEditError] = useState<string | null>(null);

  const toggle = (id: string, checked: boolean) => {
    setSelected(prev => checked ? [...prev, id] : prev.filter(v => v !== id));
  };

  /** One address, one row: a custom site cannot duplicate a preset or another
   *  custom site (probe answers are keyed by URL, so duplicates would share a
   *  result slot and read as two sites that always agree). */
  const urlTaken = (raw: string, skipId?: string): boolean => {
    const target = normalizeTestSiteUrl(raw);
    if (!target) return false;
    return allTestSites(custom).some(site => site.id !== skipId && normalizeTestSiteUrl(site.url) === target);
  };

  const addSite = () => {
    const normalized = normalizeTestSiteUrl(newUrl);
    if (!normalized) {
      setFormError('proxy.testSiteUrlInvalid');
      return;
    }
    if (urlTaken(normalized)) {
      setFormError('proxy.testSiteDuplicate');
      return;
    }
    const id = newCustomTestSiteId();
    setCustom(prev => [...prev, { id, label: newLabel.trim() || endpointHost(normalized), url: normalized }]);
    setSelected(prev => [...prev, id]);
    setNewLabel('');
    setNewUrl('');
    setFormError(null);
  };

  const startEdit = (site: CustomTestSite) => {
    setEditingId(site.id);
    setEditLabel(site.label);
    setEditUrl(site.url);
    setEditError(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditError(null);
  };

  const commitEdit = () => {
    if (editingId === null) return;
    const normalized = normalizeTestSiteUrl(editUrl);
    if (!normalized) {
      setEditError('proxy.testSiteUrlInvalid');
      return;
    }
    if (urlTaken(normalized, editingId)) {
      setEditError('proxy.testSiteDuplicate');
      return;
    }
    setCustom(prev => prev.map(site => site.id === editingId
      ? { ...site, label: editLabel.trim() || endpointHost(normalized), url: normalized }
      : site));
    cancelEdit();
  };

  const removeSite = (id: string) => {
    setCustom(prev => prev.filter(site => site.id !== id));
    setSelected(prev => prev.filter(v => v !== id));
    if (editingId === id) cancelEdit();
  };

  /** Restore the factory ticks for the built-in roster. Custom sites are the
   *  operator's data, not a default, so they stay — and keep their own tick. */
  const resetToDefaults = () => {
    setSelected(prev => [
      ...DEFAULT_TEST_PRESET_IDS,
      ...custom.map(site => site.id).filter(id => prev.includes(id)),
    ]);
  };

  const rowStyle: React.CSSProperties = {
    display: 'flex',
    alignItems: 'center',
    gap: 8,
    padding: '6px 10px',
    borderRadius: 6,
    border: '1px solid var(--divider)',
    minWidth: 0,
  };
  const nameStyle: React.CSSProperties = { display: 'block', fontSize: 'var(--text-sm)', fontWeight: 'var(--font-semibold)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
  const hostStyle: React.CSSProperties = { display: 'block', fontFamily: 'var(--font-mono)', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' };
  const errorStyle: React.CSSProperties = { fontSize: 'var(--text-xs)', color: 'var(--accent-rose)', lineHeight: 'var(--leading-normal)' };
  const sectionTitleStyle: React.CSSProperties = { fontSize: 'var(--text-xs)', fontWeight: 'var(--font-semibold)', color: 'var(--text-dim)' };

  const renderSiteText = (site: TestSite | CustomTestSite) => (
    <span style={{ minWidth: 0, flex: 1 }}>
      <span title={site.label} style={nameStyle}>{site.label}</span>
      <span title={site.url} style={hostStyle}>{endpointHost(site.url)}</span>
    </span>
  );

  return (
    <Dialog
      title={t('proxy.testManageTitle')}
      subtitle={t('proxy.testManageHint')}
      onClose={onClose}
      closeLabel={t('common.close')}
      width={600}
      footerLeft={
        <button className="btn" onClick={resetToDefaults}>{t('proxy.testManageReset')}</button>
      }
      footerRight={
        <>
          <button className="btn" onClick={onClose}>{t('common.cancel')}</button>
          <button className="btn btn-primary" onClick={() => {
            // An inline edit is part of this save. Committing the previous
            // roster would drop the address the operator just typed.
            let roster = custom;
            if (editingId !== null) {
              const normalized = normalizeTestSiteUrl(editUrl);
              if (!normalized) {
                setEditError('proxy.testSiteUrlInvalid');
                return;
              }
              if (urlTaken(normalized, editingId)) {
                setEditError('proxy.testSiteDuplicate');
                return;
              }
              roster = custom.map(site => site.id === editingId
                ? { ...site, label: editLabel.trim() || endpointHost(normalized), url: normalized }
                : site);
            }
            onSave(selected, roster);
          }}>{t('common.save')}</button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div style={sectionTitleStyle}>{t('proxy.testSitePresetTitle')}</div>
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: 6 }}>
          {TEST_URL_PRESETS.map(preset => (
            <label key={preset.id} style={{ ...rowStyle, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={selected.includes(preset.id)}
                onChange={e => toggle(preset.id, e.target.checked)}
                style={{ accentColor: 'var(--accent)', flexShrink: 0 }}
              />
              <EndpointLogo mark={preset.logo} size={28} />
              {renderSiteText(preset)}
            </label>
          ))}
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid var(--divider)', paddingTop: 12 }}>
        <div style={sectionTitleStyle}>{t('proxy.testSiteCustomTitle')}</div>
        {custom.length === 0 && (
          <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)', lineHeight: 'var(--leading-normal)' }}>
            {t('proxy.testSiteEmpty')}
          </div>
        )}
        {custom.length > 0 && (
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(250px, 1fr))', gap: 6 }}>
            {custom.map(site => {
              if (editingId === site.id) {
                return (
                  <div key={site.id} style={{ ...rowStyle, gridColumn: '1 / -1', flexDirection: 'column', alignItems: 'stretch', gap: 6, padding: '8px 10px', cursor: 'default' }}>
                    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                      <EndpointLogo mark={{ kind: 'globe' }} size={28} />
                      <input
                        className="input"
                        style={{ flex: '0 1 140px', minWidth: 100 }}
                        value={editLabel}
                        aria-label={t('proxy.testSiteNamePlaceholder')}
                        placeholder={t('proxy.testSiteNamePlaceholder')}
                        spellCheck={false}
                        onChange={e => setEditLabel(e.target.value)}
                      />
                      <input
                        className="input"
                        style={{ flex: '1 1 200px', minWidth: 140, fontFamily: 'var(--font-mono)' }}
                        value={editUrl}
                        aria-label={t('proxy.testSiteUrlPlaceholder')}
                        placeholder={t('proxy.testSiteUrlPlaceholder')}
                        spellCheck={false}
                        onChange={e => setEditUrl(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); commitEdit(); } }}
                      />
                      <button type="button" className="btn btn-sm btn-icon" title={t('common.confirm')} aria-label={t('common.confirm')} onClick={commitEdit}>
                        <Check size={ICON_SIZE['sm']} />
                      </button>
                      <button type="button" className="btn btn-sm btn-icon" title={t('common.cancel')} aria-label={t('common.cancel')} onClick={cancelEdit}>
                        <X size={ICON_SIZE['sm']} />
                      </button>
                    </div>
                    {editError && <div role="alert" style={errorStyle}>{t(editError)}</div>}
                  </div>
                );
              }
              return (
                <div key={site.id} style={rowStyle}>
                  <label style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flex: 1, cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={selected.includes(site.id)}
                      onChange={e => toggle(site.id, e.target.checked)}
                      style={{ accentColor: 'var(--accent)', flexShrink: 0 }}
                    />
                    <EndpointLogo mark={{ kind: 'globe' }} size={28} />
                    {renderSiteText(site)}
                  </label>
                  <button
                    type="button"
                    className="btn btn-sm btn-icon"
                    title={t('common.edit')}
                    aria-label={`${t('common.edit')} ${site.label}`}
                    onClick={() => startEdit(site)}
                  >
                    <Pencil size={ICON_SIZE['xs']} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-icon"
                    style={{ color: 'var(--accent-rose)' }}
                    title={t('common.delete')}
                    aria-label={`${t('common.delete')} ${site.label}`}
                    onClick={() => removeSite(site.id)}
                  >
                    <Trash2 size={ICON_SIZE['xs']} />
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <form
          style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}
          onSubmit={e => { e.preventDefault(); addSite(); }}
        >
          <input
            className="input"
            style={{ flex: '0 1 140px', minWidth: 100 }}
            value={newLabel}
            aria-label={t('proxy.testSiteNamePlaceholder')}
            placeholder={t('proxy.testSiteNamePlaceholder')}
            spellCheck={false}
            onChange={e => setNewLabel(e.target.value)}
          />
          <input
            className="input"
            style={{ flex: '1 1 200px', minWidth: 140, fontFamily: 'var(--font-mono)' }}
            value={newUrl}
            aria-label={t('proxy.testSiteUrlPlaceholder')}
            placeholder={t('proxy.testSiteUrlPlaceholder')}
            spellCheck={false}
            onChange={e => { setNewUrl(e.target.value); setFormError(null); }}
          />
          <button type="submit" className="btn" disabled={!newUrl.trim()}>
            <Plus size={ICON_SIZE['sm']} />
            <span>{t('proxy.testSiteAdd')}</span>
          </button>
        </form>
        {formError && <div role="alert" style={errorStyle}>{t(formError)}</div>}
      </div>
    </Dialog>
  );
};
