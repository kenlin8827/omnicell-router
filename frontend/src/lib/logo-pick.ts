import { open as openDialog } from '@tauri-apps/plugin-dialog';
import { readFile } from '@tauri-apps/plugin-fs';
import { isDesktopShell } from './download';

const LOGO_EXTENSIONS = ['png', 'jpg', 'jpeg', 'webp', 'svg', 'ico'];

/**
 * Logo file picking shared by every logo field.
 *
 * In a plain browser the picker is a label-wrapped hidden
 * `<input type=file>` — the chooser opens natively, no synthetic
 * click involved (a detached input + `.click()` opens no chooser in
 * WebView2). In the DESKTOP shell the console is a remote page and
 * the engine swallows that chooser entirely: pick through the
 * NATIVE open dialog + fs read instead (same idiom as
 * download.ts's save+write pair — the open dialog extends the fs
 * scope to the picked path).
 */
export async function pickLogoFile(): Promise<File | null> {
  if (!isDesktopShell()) return null; // caller falls back to the label input
  const path = await openDialog({
    multiple: false,
    filters: [{ name: 'Logo', extensions: LOGO_EXTENSIONS }],
  });
  if (typeof path !== 'string') return null;
  const bytes = await readFile(path);
  const name = path.split(/[\\/]/).pop() || 'logo';
  return new File([bytes], name);
}

export const isDesktopPicker = isDesktopShell;
