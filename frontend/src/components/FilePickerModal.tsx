/**
 * FilePickerModal — Finder-style browser over the gateway filesystem.
 *
 * Layout mirrors macOS Finder's open panel: a favorites/recents sidebar on
 * the left, Miller columns in the main pane (click a folder to push the next
 * column). Absolute paths still come from `GET /api/admin/local-models/fs`
 * because the browser cannot hand them out.
 */
import React, { useEffect, useRef, useState } from 'react';
import { Boxes, ChevronRight, Clock, File, Folder, FolderOpen, HardDrive, Home } from 'lucide-react';
import {
  api,
  type FsEntry,
  type FsListingResponse,
  type FsPlace,
} from '../lib/api';
import { useI18n } from '../i18n/I18nContext';
import { modelFileRoleLabelKey, modelFileRoleMatches } from '../lib/model-file-roles';
import { Dialog } from './Dialog';
import { ICON_SIZE } from '../lib/icon-size';

const RECENTS_KEY = 'ocr.fsPicker.recents';
const RECENTS_MAX = 6;
/** Cap visible Miller columns; older ones scroll off to the left. */
const MAX_COLUMNS = 3;

function loadRecents(): string[] {
  try {
    const raw = sessionStorage.getItem(RECENTS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
  } catch {
    return [];
  }
}

function pushRecent(path: string): void {
  if (!path) return;
  const next = [path, ...loadRecents().filter((p) => p !== path)].slice(0, RECENTS_MAX);
  try {
    sessionStorage.setItem(RECENTS_KEY, JSON.stringify(next));
  } catch {
    // Private mode / quota — recents are convenience only.
  }
}

function basename(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || p || '/';
}

function isWindowsHome(home: string): boolean {
  return /\\/.test(home) || /^[A-Za-z]:/.test(home);
}

type SidebarItem = {
  id: string;
  label: string;
  path: string;
  icon: 'home' | 'drives' | 'folder' | 'clock' | 'place';
};

export const FilePickerModal: React.FC<{
  open: boolean;
  mode: 'dir' | 'file';
  accept?: string[];
  /**
   * Extra file-name gate beside `accept` — a file must match to be listed
   * (directories always pass). For pickers whose target is defined by NAME as
   * well as extension: the projector is an `mmproj*.gguf`, while the weights
   * beside it are GGUFs too. Must not carry the `g` flag (`.test()` is
   * stateful); applied client-side after the server's extension filter.
   */
  namePattern?: RegExp;
  allowPickDir?: boolean;
  /** Model-file mode: the server classifies roles and hides internal `.sha256`
   *  / `.part` sidecars. Only model selectors ask for it; ordinary file pickers
   *  (executables, configs) list raw files. Implied when `role` is set. */
  models?: boolean;
  /** The model-file role the calling field reads (`ple`, `projector`, …). The
   *  picker defaults to showing only matching files (plus directories) and
   *  offers a toggle to show everything. */
  role?: string;
  initialPath?: string;
  onPick: (path: string) => void;
  onClose: () => void;
}> = ({ open, mode, accept, namePattern, allowPickDir = false, models, role, initialPath, onPick, onClose }) => {
  const { t } = useI18n();
  /** Miller column trail — each entry is one loaded directory listing. */
  const [columns, setColumns] = useState<FsListingResponse[]>([]);
  /** Selection inside the rightmost interactive column. */
  const [selected, setSelected] = useState<FsEntry | null>(null);
  /** When a role is requested, only files of that role are listed by default. */
  const [onlyRole, setOnlyRole] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [home, setHome] = useState('');
  const [places, setPlaces] = useState<FsPlace[]>([]);
  const [recents, setRecents] = useState<string[]>([]);
  const [pathEditing, setPathEditing] = useState(false);
  const [pathInput, setPathInput] = useState('');
  const columnsScrollRef = useRef<HTMLDivElement>(null);
  const pathInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const focusColRef = useRef<HTMLDivElement>(null);

  const wantFiles = mode === 'file';
  const ext = accept && accept.length > 0 ? accept : undefined;
  const modelFiles = wantFiles && (!!models || !!role);
  const current = columns[columns.length - 1] ?? null;
  const roleFilterOn = modelFiles && !!role && onlyRole;
  const roleLabel = role
    ? (() => {
        const key = modelFileRoleLabelKey(role);
        return key ? t(key) : role;
      })()
    : '';

  const fetchListing = async (target: string, signal: AbortSignal): Promise<FsListingResponse> => {
    const next = await api.listFsDirectory(target, {
      files: wantFiles,
      ext,
      ...(modelFiles ? { models: true } : {}),
    });
    if (signal.aborted) throw new DOMException('aborted', 'AbortError');
    if (wantFiles && namePattern) {
      return { ...next, entries: next.entries.filter((entry) => entry.type === 'dir' || namePattern.test(entry.name)) };
    }
    return next;
  };

  /** Replace the whole column trail with a single root listing. */
  const jumpTo = async (target: string) => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);
    setError('');
    setSelected(null);
    setPathEditing(false);
    try {
      const next = await fetchListing(target, ac.signal);
      if (ac.signal.aborted) return;
      setHome(next.home);
      setPlaces(next.places ?? []);
      setColumns([next]);
      setPathInput(next.path);
    } catch (err) {
      if (ac.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) return;
      const message = err instanceof Error ? err.message : String(err);
      try {
        const fallback = await fetchListing('', ac.signal);
        if (ac.signal.aborted) return;
        setHome(fallback.home);
        setPlaces(fallback.places ?? []);
        setColumns([fallback]);
        setPathInput(fallback.path);
        setError(message);
      } catch (fallbackErr) {
        if (ac.signal.aborted || (fallbackErr instanceof DOMException && fallbackErr.name === 'AbortError')) return;
        setError(fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr));
      }
    } finally {
      if (!ac.signal.aborted) setLoading(false);
    }
  };

  /** Push (or replace from `fromIndex`) a folder column — Miller navigation. */
  const openFolder = async (folderPath: string, fromIndex: number) => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setLoading(true);
    setError('');
    setSelected(null);
    setPathEditing(false);
    try {
      const next = await fetchListing(folderPath, ac.signal);
      if (ac.signal.aborted) return;
      setHome(next.home);
      setPlaces(next.places ?? []);
      setColumns((prev) => {
        const kept = prev.slice(0, fromIndex + 1);
        const trail = [...kept, next];
        return trail.length > MAX_COLUMNS ? trail.slice(trail.length - MAX_COLUMNS) : trail;
      });
      setPathInput(next.path);
    } catch (err) {
      if (ac.signal.aborted || (err instanceof DOMException && err.name === 'AbortError')) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!ac.signal.aborted) setLoading(false);
    }
  };

  useEffect(() => {
    if (!open) {
      abortRef.current?.abort();
      return;
    }
    setColumns([]);
    setSelected(null);
    setOnlyRole(true);
    setPathEditing(false);
    setError('');
    setPlaces([]);
    setRecents(loadRecents());
    void jumpTo(initialPath?.trim() ?? '');
    return () => abortRef.current?.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  useEffect(() => {
    if (!pathEditing) return;
    pathInputRef.current?.focus();
    pathInputRef.current?.select();
  }, [pathEditing]);

  // Keep the newest column in view after a push, and give it keyboard focus.
  useEffect(() => {
    const scroller = columnsScrollRef.current;
    if (scroller) scroller.scrollLeft = scroller.scrollWidth;
    focusColRef.current?.focus({ preventScroll: true });
  }, [columns.length]);

  if (!open) return null;

  const selectionHidden = roleFilterOn && !!role && selected?.type === 'file' && !modelFileRoleMatches(selected.role, role);
  const activeSelection = selectionHidden ? null : selected;

  const confirmPath = (() => {
    if (mode === 'file') {
      if (activeSelection?.type === 'file') return activeSelection.path;
      if (allowPickDir && activeSelection?.type === 'dir') return activeSelection.path;
      if (allowPickDir && current?.path) return current.path;
      return '';
    }
    if (activeSelection?.type === 'dir') return activeSelection.path;
    return current?.path ?? '';
  })();

  const commit = (path: string) => {
    if (!path) return;
    pushRecent(path);
    onPick(path);
  };

  // Favorites = OS anchors only. Places = server-discovered quick-jump list
  // (pinned while browsing inside a place).
  const favorites: SidebarItem[] = [];
  if (home) {
    favorites.push({ id: 'home', label: t('localModels.pickerHome'), path: home, icon: 'home' });
  }
  if (home && isWindowsHome(home)) {
    favorites.push({ id: 'drives', label: t('localModels.pickerDrives'), path: '', icon: 'drives' });
  }
  const favoritePaths = new Set(favorites.map((f) => f.path));

  const placeItems: SidebarItem[] = [];
  const placePaths = new Set<string>();
  for (const place of places) {
    if (!place.path || favoritePaths.has(place.path) || placePaths.has(place.path)) continue;
    placePaths.add(place.path);
    placeItems.push({
      id: `place:${place.id}`,
      label: t(place.labelKey),
      path: place.path,
      icon: 'place',
    });
  }

  const recentItems: SidebarItem[] = recents
    .filter((p) => p && p !== current?.path && !favoritePaths.has(p) && !placePaths.has(p))
    .slice(0, RECENTS_MAX)
    .map((p) => ({ id: `r:${p}`, label: basename(p), path: p, icon: 'clock' as const }));

  const sidebarActivePath = current?.path ?? '';

  /** True when `child` is the root or a descendant (Windows/POSIX separators). */
  const pathIsUnder = (child: string, root: string): boolean => {
    if (!root) return child === '';
    if (!child) return false;
    const norm = (p: string) => p.replace(/[/\\]+$/, '').toLowerCase();
    const c = norm(child);
    const r = norm(root);
    return c === r || c.startsWith(`${r}\\`) || c.startsWith(`${r}/`);
  };

  const title =
    mode === 'dir'
      ? t('localModels.pickerTitleDir')
      : allowPickDir
        ? t('localModels.pickerTitleImport')
        : t('localModels.pickerTitleFile');

  const primaryLabel =
    activeSelection?.type === 'file' || (mode === 'file' && !allowPickDir)
      ? t('localModels.pickerChooseFile')
      : t('localModels.pickerChooseDir');

  const onColumnKeyDown = (e: React.KeyboardEvent, columnIndex: number, entries: FsEntry[]) => {
    if (pathEditing) return;
    const col = columns[columnIndex];
    if (!col) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const delta = e.key === 'ArrowDown' ? 1 : -1;
      const idx = activeSelection ? entries.findIndex((x) => x.path === activeSelection.path) : -1;
      const next = entries[Math.max(0, Math.min(entries.length - 1, (idx < 0 ? (delta > 0 ? -1 : 0) : idx) + delta))];
      if (next) setSelected(next);
    } else if (e.key === 'ArrowRight' && activeSelection?.type === 'dir') {
      e.preventDefault();
      void openFolder(activeSelection.path, columnIndex);
    } else if (e.key === 'ArrowLeft' && columnIndex > 0) {
      e.preventDefault();
      setColumns((prev) => prev.slice(0, columnIndex));
      setSelected(null);
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (activeSelection?.type === 'dir') void openFolder(activeSelection.path, columnIndex);
      else if (activeSelection?.type === 'file') commit(activeSelection.path);
      else if (confirmPath) commit(confirmPath);
    } else if (e.key === 'Backspace' && col.parent != null) {
      e.preventDefault();
      void jumpTo(col.parent);
    }
  };

  const sidebarBtn = (item: SidebarItem) => {
    const active = item.icon === 'place'
      ? pathIsUnder(sidebarActivePath, item.path)
      : item.path === sidebarActivePath;
    const Icon =
      item.icon === 'home' ? Home
        : item.icon === 'drives' ? HardDrive
          : item.icon === 'clock' ? Clock
            : item.icon === 'place' ? Boxes
              : Folder;
    return (
      <button
        key={item.id}
        type="button"
        title={item.path || item.label}
        disabled={loading && active}
        onClick={() => void jumpTo(item.path)}
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          width: '100%',
          border: 'none',
          borderRadius: 6,
          padding: '5px 8px',
          background: active ? 'color-mix(in srgb, var(--accent) 18%, transparent)' : 'transparent',
          color: active ? 'var(--text-main)' : 'var(--text-dim)',
          fontSize: 'var(--text-xs)',
          fontWeight: active ? 'var(--font-semibold)' : 'var(--font-regular)',
          textAlign: 'left',
          cursor: 'pointer',
        }}
        onMouseEnter={(e) => {
          if (!active) e.currentTarget.style.background = 'var(--surface-hover)';
        }}
        onMouseLeave={(e) => {
          if (!active) e.currentTarget.style.background = 'transparent';
        }}
      >
        <Icon size={ICON_SIZE['sm']} style={{ flexShrink: 0, color: active ? 'var(--accent)' : 'var(--text-dim)' }} />
        <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{item.label}</span>
      </button>
    );
  };

  return (
    <Dialog
      title={title}
      closeLabel={t('common.cancel')}
      onClose={onClose}
      width={780}
      maxSize={{ width: 'min(860px, 94vw)', height: 'min(640px, 88vh)' }}
      footerLeft={
        <span style={{ fontSize: 'var(--text-2xs)', color: 'var(--text-dim)', fontFamily: 'var(--font-mono)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 360 }} title={confirmPath || current?.path || ''}>
          {confirmPath || current?.path || (current ? t('localModels.pickerDrives') : '…')}
        </span>
      }
      footerRight={
        <>
          <button type="button" className="btn" onClick={onClose}>{t('common.cancel')}</button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={loading || !confirmPath}
            onClick={() => commit(confirmPath)}
          >
            <FolderOpen size={ICON_SIZE['sm']} />
            <span>{primaryLabel}</span>
          </button>
        </>
      }
    >
      {/* Finder body: sidebar | columns — fills the dialog's remaining height. */}
      <div
        style={{
          flex: '1 1 auto',
          minHeight: 360,
          display: 'flex',
          border: '1px solid var(--divider)',
          borderRadius: 10,
          overflow: 'hidden',
          background: 'var(--chip-bg)',
        }}
      >
        {/* Sidebar */}
        <aside
          style={{
            width: 168,
            flexShrink: 0,
            borderRight: '1px solid var(--divider)',
            padding: '10px 8px',
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
            overflowY: 'auto',
            background: 'color-mix(in srgb, var(--chip-bg) 60%, transparent)',
          }}
        >
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <div style={{ fontSize: 'var(--text-2xs)', fontWeight: 'var(--font-medium)', letterSpacing: 'var(--tracking-wide)', textTransform: 'uppercase', color: 'var(--text-dim)', padding: '0 8px 4px' }}>
              {t('localModels.pickerFavorites')}
            </div>
            {favorites.map(sidebarBtn)}
          </div>
          {placeItems.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <div style={{ fontSize: 'var(--text-2xs)', fontWeight: 'var(--font-medium)', letterSpacing: 'var(--tracking-wide)', textTransform: 'uppercase', color: 'var(--text-dim)', padding: '0 8px 4px' }}>
                {t('localModels.pickerPlaces')}
              </div>
              {placeItems.map(sidebarBtn)}
            </div>
          )}
          {recentItems.length > 0 && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
              <div style={{ fontSize: 'var(--text-2xs)', fontWeight: 'var(--font-medium)', letterSpacing: 'var(--tracking-wide)', textTransform: 'uppercase', color: 'var(--text-dim)', padding: '0 8px 4px' }}>
                {t('localModels.pickerRecents')}
              </div>
              {recentItems.map(sidebarBtn)}
            </div>
          )}
        </aside>

        {/* Main pane */}
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', background: 'var(--bg, transparent)' }}>
          {/* Path bar */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 10px',
              borderBottom: '1px solid var(--divider)',
              minHeight: 40,
              background: 'color-mix(in srgb, var(--chip-bg) 40%, transparent)',
            }}
          >
            {pathEditing ? (
              <input
                ref={pathInputRef}
                className="input"
                value={pathInput}
                onChange={(e) => setPathInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !loading) void jumpTo(pathInput.trim());
                  if (e.key === 'Escape') {
                    setPathInput(current?.path ?? '');
                    setPathEditing(false);
                  }
                }}
                onBlur={() => {
                  if (pathInput.trim() === (current?.path ?? '')) setPathEditing(false);
                }}
                placeholder={t('localModels.pickerPathHint')}
                spellCheck={false}
                style={{ flex: 1, fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)', minWidth: 0 }}
              />
            ) : (
              <button
                type="button"
                onClick={() => {
                  setPathInput(current?.path ?? '');
                  setPathEditing(true);
                }}
                title={t('localModels.pickerPathHint')}
                style={{
                  flex: 1,
                  minWidth: 0,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 2,
                  border: '1px solid var(--divider)',
                  borderRadius: 6,
                  padding: '4px 8px',
                  background: 'transparent',
                  cursor: 'text',
                  textAlign: 'left',
                  overflow: 'hidden',
                }}
              >
                {!current?.path ? (
                  <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.pickerDrives')}</span>
                ) : (
                  (() => {
                    const parts = current.path.split(/[\\/]/).filter(Boolean);
                    // Keep the last few segments visible like Finder's collapsed path.
                    const shown = parts.length <= 4 ? parts : ['…', ...parts.slice(-3)];
                    return shown.map((part, i) => (
                      <React.Fragment key={`${part}-${i}`}>
                        {i > 0 && <ChevronRight size={ICON_SIZE['xs']} style={{ color: 'var(--text-dim)', flexShrink: 0 }} />}
                        <span style={{
                          fontSize: 'var(--text-xs)',
                          color: i === shown.length - 1 ? 'var(--text-main)' : 'var(--text-dim)',
                          fontWeight: i === shown.length - 1 ? 'var(--font-semibold)' : 'var(--font-regular)',
                          maxWidth: 120,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        >
                          {part}
                        </span>
                      </React.Fragment>
                    ));
                  })()
                )}
              </button>
            )}
            {wantFiles && role && (
              <label
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 4,
                  flexShrink: 0,
                  fontSize: 'var(--text-2xs)',
                  color: 'var(--text-dim)',
                  cursor: 'pointer',
                  whiteSpace: 'nowrap',
                }}
              >
                <input
                  type="checkbox"
                  checked={onlyRole}
                  onChange={(e) => {
                    const checked = e.target.checked;
                    setOnlyRole(checked);
                    if (checked && selected?.type === 'file' && !modelFileRoleMatches(selected.role, role)) {
                      setSelected(null);
                    }
                  }}
                />
                <span>{t('localModels.pickerFilteredRole', { role: roleLabel })}</span>
              </label>
            )}
          </div>

          {/* Miller columns */}
          <div
            ref={columnsScrollRef}
            style={{
              flex: 1,
              minHeight: 0,
              display: 'flex',
              overflowX: 'auto',
              overflowY: 'hidden',
            }}
          >
            {columns.length === 0 && loading && (
              <div style={{ padding: 20, fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>{t('localModels.pickerLoading')}</div>
            )}
            {columns.length === 0 && !loading && error && (
              <div style={{ padding: 20, fontSize: 'var(--text-xs)', color: 'var(--accent-amber)' }}>{error}</div>
            )}
            {columns.map((col, colIndex) => {
              const allEntries = col.entries;
              const entries = roleFilterOn && role
                ? allEntries.filter((entry) => entry.type === 'dir' || modelFileRoleMatches(entry.role, role))
                : allEntries;
              const isLast = colIndex === columns.length - 1;
              return (
                <div
                  key={`${col.path || 'root'}:${colIndex}`}
                  ref={isLast ? focusColRef : undefined}
                  tabIndex={isLast ? 0 : -1}
                  onKeyDown={(e) => onColumnKeyDown(e, colIndex, entries)}
                  style={{
                    flex: columns.length === 1 ? '1 1 auto' : '0 0 220px',
                    width: columns.length === 1 ? '100%' : 220,
                    minWidth: columns.length === 1 ? 0 : 180,
                    borderRight: isLast ? 'none' : '1px solid var(--divider)',
                    overflowY: 'auto',
                    outline: 'none',
                    display: 'flex',
                    flexDirection: 'column',
                  }}
                >
                  {loading && isLast && (
                    <div style={{ padding: '10px 12px', fontSize: 'var(--text-2xs)', color: 'var(--text-dim)' }}>{t('localModels.pickerLoading')}</div>
                  )}
                  {!loading && error && isLast && (
                    <div style={{ padding: '10px 12px', fontSize: 'var(--text-2xs)', color: 'var(--accent-amber)' }}>{error}</div>
                  )}
                  {!loading && entries.length === 0 && (
                    <div style={{ padding: '14px 12px', fontSize: 'var(--text-xs)', color: 'var(--text-dim)' }}>
                      {roleFilterOn && allEntries.length > 0
                        ? t('localModels.pickerNoRoleMatch', { role: roleLabel })
                        : t('localModels.pickerEmpty')}
                    </div>
                  )}
                  {entries.map((entry) => {
                    const active = selected?.path === entry.path
                      || (entry.type === 'dir' && columns[colIndex + 1]?.path === entry.path);
                    const Icon = entry.type === 'dir'
                      ? (active ? FolderOpen : Folder)
                      : File;
                    const roleKey = modelFiles && entry.type === 'file' ? modelFileRoleLabelKey(entry.role) : null;
                    const expectedRole = !!role && modelFileRoleMatches(entry.role, role);
                    return (
                      <button
                        key={entry.path}
                        type="button"
                        data-path={entry.path}
                        onClick={() => {
                          setSelected(entry);
                          if (entry.type === 'dir') void openFolder(entry.path, colIndex);
                          else setColumns((prev) => prev.slice(0, colIndex + 1));
                        }}
                        onDoubleClick={() => {
                          if (entry.type === 'dir') void openFolder(entry.path, colIndex);
                          else commit(entry.path);
                        }}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          width: '100%',
                          border: 'none',
                          borderRadius: 0,
                          padding: '6px 10px',
                          background: active ? 'color-mix(in srgb, var(--accent) 16%, transparent)' : 'transparent',
                          color: 'var(--text-main)',
                          fontSize: 'var(--text-sm)',
                          textAlign: 'left',
                          cursor: 'pointer',
                        }}
                      >
                        <Icon
                          size={ICON_SIZE['sm']}
                          style={{
                            flexShrink: 0,
                            color: entry.type === 'dir' ? 'var(--accent)' : (active ? 'var(--accent)' : 'var(--text-dim)'),
                          }}
                        />
                        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {entry.name}
                        </span>
                        {roleKey && (
                          <span
                            style={{
                              flexShrink: 0,
                              fontSize: 'var(--text-2xs)',
                              lineHeight: 'var(--leading-tight)',
                              padding: '1px 5px',
                              borderRadius: 999,
                              border: '1px solid var(--divider)',
                              color: expectedRole ? 'var(--accent)' : 'var(--text-dim)',
                              background: 'var(--chip-bg)',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {t(roleKey)}
                          </span>
                        )}
                        {entry.type === 'dir' && (
                          <ChevronRight size={ICON_SIZE['xs']} style={{ flexShrink: 0, color: 'var(--text-dim)', opacity: active ? 1 : 0.5 }} />
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    </Dialog>
  );
};
