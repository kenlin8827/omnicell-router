/**
 * Persistent console preferences for the sessions page. Everything here is
 * best-effort localStorage access: an unavailable store simply leaves the
 * operator's choice unremembered and never breaks the page.
 */

/** Remembered row-filter choices. An absent key = that row's own default
 *  (internal hidden, one-shot shown, subagents expanded). A `?q=` deep link
 *  still starts `Hide internal` / `Hide one-shot` OFF so the searched id stays
 *  visible; it never overwrites the remembered value. */
export const HIDE_INTERNAL_KEY = 'ocr.sessions.hideInternal';
export const HIDE_ONE_SHOT_KEY = 'ocr.sessions.hideOneShot';
export const HIDE_SUBAGENTS_KEY = 'ocr.sessions.hideSubagents';
export const HAS_CHILDREN_KEY = 'ocr.sessions.hasChildren';
/** Remembered body layout: table rows or one full-width card per session. */
export const VIEW_MODE_KEY = 'ocr.sessions.viewMode';
/** Remembered background-poll switch; an absent key keeps polling on. */
export const AUTO_REFRESH_KEY = 'ocr.sessions.autoRefresh';
/** Remembered chronology-rail collapse: an absent key keeps the rail closed. */
export const TIMELINE_COLLAPSED_KEY = 'ocr.sessions.timelineCollapsed';
/** Remembered inline chronology-rail width; the drawer keeps its own default. */
export const RAIL_WIDTH_KEY = 'ocr.sessions.railWidth';

export type SessionsViewMode = 'list' | 'cards';

/** Read a remembered filter toggle; `fallback` is the row's default. */
export const readFilterPref = (key: string, fallback: boolean): boolean => {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === '1';
  } catch {
    return fallback;
  }
};

/** Persist an explicit operator toggle (best-effort). */
export const writeFilterPref = (key: string, value: boolean): void => {
  try {
    localStorage.setItem(key, value ? '1' : '0');
  } catch {
    /* storage unavailable — the toggle just won't persist */
  }
};

/** Read the remembered body layout; anything unknown falls back to the table. */
export const readViewModePref = (): SessionsViewMode => {
  try {
    return localStorage.getItem(VIEW_MODE_KEY) === 'cards' ? 'cards' : 'list';
  } catch {
    return 'list';
  }
};

/** Persist an explicit layout choice (best-effort, same contract as above). */
export const writeViewModePref = (value: SessionsViewMode): void => {
  try {
    localStorage.setItem(VIEW_MODE_KEY, value);
  } catch {
    /* storage unavailable — the choice just won't persist */
  }
};
