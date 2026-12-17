/**
 * BrowserKitten ack handler.
 *
 * Ack posted by the generated `ocr-bridge.js` from inside the extension's
 * service worker after a reload. One-time record, not a live probe: `hooked`
 * follows what the reloaded bridge reported, never a guess from LevelDB.
 * A `remove` ack strips the bridge files again (background.js restored).
 * The nonce written into the extension folder is the credential.
 */
import {
  readBrowserKittenState,
  uninstallBrowserKittenBridge,
  writeBrowserKittenState,
} from './browserkitten.js';
import type { ClientAckResult } from './ack-types.js';

function errorBody(message: string, code: string): { error: { message: string; code: string } } {
  return { error: { message, code } };
}

export async function browserKittenAck(body: Record<string, unknown>): Promise<ClientAckResult> {
  const nonce = typeof body.nonce === 'string' ? body.nonce.trim() : '';
  const action = body.action;
  if (action !== 'apply' && action !== 'remove') {
    return {
      status: 400,
      body: errorBody("action must be 'apply' or 'remove'.", 'browserkitten_bridge_action_invalid'),
    };
  }
  const state = readBrowserKittenState();
  if (!nonce || !state?.pending || state.pending.nonce !== nonce || state.pending.action !== action) {
    return {
      status: 409,
      body: errorBody(
        'No pending BrowserKitten command matches this nonce; re-run setup in the console and reload the extension.',
        'browserkitten_bridge_nonce_invalid'
      ),
    };
  }
  const now = Date.now();
  const extensionId =
    typeof body.extensionId === 'string' && body.extensionId.trim()
      ? body.extensionId.trim().slice(0, 128)
      : undefined;

  if (action === 'remove') {
    // The bridge has applied the removal: strip it from the extension
    // folder so the next reload runs pristine BrowserKitten sources.
    for (const root of state.roots ?? []) {
      try {
        uninstallBrowserKittenBridge(root);
      } catch {
        /* best effort — the hookup itself is already disconnected */
      }
    }
    writeBrowserKittenState({
      hooked: false,
      baseURL: '',
      ...(extensionId ? { extensionId } : {}),
      updatedAt: now,
    });
    return { status: 200, body: { status: 'ok', hooked: false } };
  }

  writeBrowserKittenState({
    hooked: true,
    baseURL: state.pending.baseURL,
    ...(state.models ? { models: state.models } : {}),
    ...(state.roots ? { roots: state.roots } : {}),
    ...(extensionId ? { extensionId } : state.extensionId ? { extensionId: state.extensionId } : {}),
    updatedAt: now,
  });
  return { status: 200, body: { status: 'ok', hooked: true, baseURL: state.pending.baseURL } };
}
