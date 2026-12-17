import type { ProviderRegistry } from '../providers/registry.js';
import { refreshDirectPool } from '../providers/boot-direct.js';
import { rescanInstalledModels } from '../local/model-store.js';
import {
  discardPluginPackage,
  installPluginPackage,
  listInstalledPlugins,
  loadInstalledPlugins,
  packageIdOf,
  pluginPackageZip,
  syncPluginPresets,
} from './host.js';

/**
 * The ONE install pipeline (ADR-0017 §6 / ADR-0037).
 *
 * A package arrives from exactly two places: the console's file picker (raw
 * bytes in a POST body) and the plugin market (bytes the backend downloaded
 * from a repository the registry names). Both must land identically — same
 * version gate, same engine parking, same discard-and-roll-back on a failed
 * load, same preset registration, same pool refresh — so there is one function,
 * not two routes that agree today and drift tomorrow.
 *
 * Answers a status + body rather than touching a reply: the caller owns the
 * envelope it sends (`status: 'error'` vs `status: 'ok'`), and the market verb
 * adds nothing to it.
 */

export interface PluginInstallOutcome {
  statusCode: number;
  body: Record<string, unknown>;
}

export async function installPluginBytes(
  bytes: Uint8Array,
  registry: ProviderRegistry,
  /** The caller states that a LOWER version is intentional. `installPluginPackage`
   *  refuses a downgrade because the console's upload picker cannot tell a
   *  mistake from a rollback — but the market's "install this tag" verb CAN: the
   *  operator picked that version off a list. */
  opts: { allowDowngrade?: boolean } = {}
): Promise<PluginInstallOutcome> {
  // Snapshot the version this upload is about to REPLACE (a packaged one — a
  // dev-tree plugin is not ours to materialize here). A failed upgrade must not
  // delete a working install. `disabled` does NOT disqualify the snapshot: a
  // switched-off package is still an install the operator owns, and a broken
  // upload over it would otherwise leave them with nothing to roll back to.
  let previous: Uint8Array | undefined;
  try {
    const target = packageIdOf(new Uint8Array(bytes));
    const existing = listInstalledPlugins().find((p) => p.id === target);
    if (existing?.source === 'packaged') previous = await pluginPackageZip(target);
  } catch {
    // unreadable upload: installPluginPackage below reports it properly
  }
  const { id: installed, version: installedVersion, replacedVersion } = installPluginPackage(
    new Uint8Array(bytes),
    opts.allowDowngrade ? { allowDowngrade: true } : {}
  );
  await loadInstalledPlugins();
  const plugins = listInstalledPlugins();
  // An engine-INCOMPATIBLE package is not a broken one: it is on disk, it is
  // listed as disabled, and it becomes usable in place once the matching side is
  // updated. Discarding it would only make the operator upload the same file
  // again after that update, so the discard / rollback path below stays reserved
  // for packages that genuinely fail to load. The test is the ROW'S OWN flag,
  // never `disabled && !loaded` — an operator-disabled package satisfies that
  // shape too, and a failed load of one must still be discarded and rolled back.
  //
  // The upload itself is PARKED, not refused (ADR-0036 §5): the engine gate lets
  // an incompatible package land and this branch reports it in the 200 body
  // (`incompatible: true`) so the console toasts the honest outcome instead of a
  // green "installed" over a dead row. A swap that would displace a package this
  // host CAN run is still refused up front, inside `installPluginPackage`.
  const view = plugins.find((p) => p.id === installed);
  const incompatible = view?.incompatible === true;
  if (!view?.loaded && !incompatible) {
    // a package that cannot load would re-fail every boot — discard it; discard
    // BEFORE preset sync / pool refresh so a broken package registers nothing
    discardPluginPackage(installed);
    // Roll BACK to the version that was working until this upload, so a bad
    // upgrade is a no-op instead of a lost plugin.
    if (previous) {
      // A ROLLBACK is the one legitimate downgrade: the caller did not ask for
      // it, the loader did — the version guard exists for uploads, and it must
      // not block the recovery path.
      installPluginPackage(previous, { allowDowngrade: true });
      await loadInstalledPlugins();
      return {
        statusCode: 422,
        body: {
          status: 'error',
          error: `package rejected and discarded (${view?.error ?? 'unknown error'}); rolled back to the previously installed version`,
          plugins: listInstalledPlugins(),
        },
      };
    }
    // Reload AFTER the discard: otherwise the response would hand the console a
    // row for a package that is no longer on disk (the list is the disk's truth,
    // not the last failed import's).
    await loadInstalledPlugins();
    return {
      statusCode: 422,
      body: {
        status: 'error',
        error: `package installed but failed to load (discarded): ${view?.error ?? 'unknown error'}`,
        plugins: listInstalledPlugins(),
      },
    };
  }
  // presets register at install time (same contract as boot/reload) — after a
  // verified successful load, BEFORE the pool refresh so the defs are routable
  // immediately on the next dispatch. An engine-refused package reaches this
  // line too: it loaded nothing, so `syncPluginPresets` has nothing of it to
  // register, and its row stays DISABLED in `plugins`.
  const registered = await syncPluginPresets();
  // A local-engine plugin replaced here changes what the cached per-model
  // verdicts (installed.json meta.engines) should say; re-derive them so the
  // run picker never hides an engine the new package can serve.
  rescanInstalledModels();
  await refreshDirectPool(registry);
  return {
    statusCode: 200,
    body: {
      status: 'ok',
      id: installed,
      version: installedVersion,
      replacedVersion,
      plugins,
      registered,
      // Kept in the 200 body so the console can toast the honest outcome: the
      // bytes landed, but the package answers nothing until one side is updated.
      // A green "installed" toast over a red row is the one reading an operator
      // must not be left with.
      ...(incompatible ? { incompatible: true, error: view.error } : {}),
    },
  };
}
