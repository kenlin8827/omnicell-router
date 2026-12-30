/**
 * Console-wide right-click menu preference — a browser-local choice, same tier
 * as the theme and navigation style: it changes nothing the gateway does, so
 * it lives in localStorage and applies live through a same-document event.
 *
 * ON by default: the console replaces the browser menu with Back/Reload/
 * Print/Copy; an explicit "0" from Settings (browser-local) turns it back
 * into the native menu.
 */
export const CONTEXT_MENU_STORAGE_KEY = 'ocr_context_menu';
/** Same-document notification so the mounted menu host re-reads the toggle
 *  without a reload; `storage` covers a second window. */
export const CONTEXT_MENU_CHANGED_EVENT = 'ocr:contextmenu';

export function readContextMenuEnabled(): boolean {
  try {
    // Only an explicit "0" turns the menu off: a first-run console has no key
    // yet and the default is ON, so an absent key must not read as "off".
    return localStorage.getItem(CONTEXT_MENU_STORAGE_KEY) !== '0';
  } catch {
    return true;
  }
}

/** Persist the toggle and notify the open console. Storage failures (private
 *  mode) must not block the live application of the change. */
export function writeContextMenuEnabled(enabled: boolean): boolean {
  try {
    localStorage.setItem(CONTEXT_MENU_STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // Best-effort; the event below still applies it to this window.
  }
  window.dispatchEvent(new Event(CONTEXT_MENU_CHANGED_EVENT));
  return enabled;
}
