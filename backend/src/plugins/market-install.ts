import type { ProviderRegistry } from '../providers/registry.js';
import { findMarketRow, prepareMarketPackage, readPluginSources, recordPluginSource } from './market.js';
import { packageIdOf } from './host.js';
import { installPluginBytes, type PluginInstallOutcome } from './install-run.js';
/**
 * ONE market install, reached from three verbs (ADR-0037 §5/§7): the market
 * card's Install, one plugin's Upgrade, and the bulk upgrade run. All three do
 * exactly this — resolve the registry row, obtain the bytes by the row's
 * method, verify the zip declares the row's id, land it through the shared
 * install pipeline, and record where it came from.
 *
 * Keeping it in one function is the same rule the upload path follows: two
 * copies of "download, verify, install, remember" would agree today and drift
 * the day one of them learns a new gate.
 */
export async function installFromMarket(
  repo: string,
  opts: { ref?: string; allowDowngrade?: boolean; upgrade?: boolean } = {},
  registry?: ProviderRegistry
): Promise<PluginInstallOutcome> {
  const row = await findMarketRow(repo, { refresh: true });
  if (!row) return { statusCode: 404, body: { status: 'error', error: `'${repo}' is not in the plugin registry` } };
  if (row.error || !row.id) {
    return {
      statusCode: 422,
      body: { status: 'error', error: row.error ?? 'the repository publishes no readable plugin.json' },
    };
  }
  // A registry has no ProviderRegistry to refresh (only a test would omit it);
  // `installPluginBytes` needs one, so a missing caller is a programming error.
  if (!registry) {
    return { statusCode: 500, body: { status: 'error', error: 'install requires the provider registry' } };
  }

  // `code` refuses here, before a clone, when the build toolchain is absent.
  const prepared = await prepareMarketPackage(row, {
    ...(opts.ref ? { ref: opts.ref } : {}),
    ...(opts.upgrade ? { upgrade: true } : {}),
  });
  if ('error' in prepared) return { statusCode: 502, body: { status: 'error', error: prepared.error } };

  let actualId: string | undefined;
  try {
    actualId = packageIdOf(new Uint8Array(prepared.bytes));
  } catch (err) {
    return {
      statusCode: 422,
      body: {
        status: 'error',
        error: `the package obtained for ${row.repo} is not a plugin zip: ${err instanceof Error ? err.message : String(err)}`,
      },
    };
  }
  if (actualId !== row.id) {
    return {
      statusCode: 422,
      body: {
        status: 'error',
        error: `the package built/downloaded for ${row.repo} declares '${actualId}' but the registry advertises '${row.id}' — refusing to install a different plugin`,
      },
    };
  }
  // A row that shares its id with another repository is never installable: the
  // id is the install identity, so landing it would SILENTLY replace the other
  // repository's plugin and rewrite its provenance. The market already marks
  // such rows (`row.conflict`) and the console disables the button — this is the
  // enforcing half, for a caller that gets here anyway (a stale page, a script).
  if (row.conflict) {
    const peers = row.conflict.repos.filter((repo) => repo !== row.repo);
    return {
      statusCode: 409,
      body: {
        status: 'error',
        error: `'${row.conflict.id}' is declared by more than one repository (${row.conflict.repos.join(', ')}) — one id must come from one repository. Remove one of them from the registry or the sources, then install.`,
        conflict: { id: row.conflict.id, repos: row.conflict.repos, peers },
      },
    };
  }
  // Provenance is the OTHER half of "one id, one repository": a plugin installed
  // from repository A must not be replaced by repository B's package, even when
  // B is the only card in the CURRENT market (A may have been removed from the
  // sources while its plugin is still installed).
  const provenance = readPluginSources()[actualId];
  if (provenance && provenance.repo !== row.repo) {
    return {
      statusCode: 409,
      body: {
        status: 'error',
        error: `'${actualId}' is currently installed from ${provenance.repo} — installing ${row.repo}'s package would replace it. Uninstall the installed copy first, or keep using its repository.`,
        conflict: { id: actualId, repos: [provenance.repo, row.repo], peers: [provenance.repo] },
      },
    };
  }

  try {
    const outcome = await installPluginBytes(
      new Uint8Array(prepared.bytes),
      registry,
      opts.allowDowngrade ? { allowDowngrade: true } : {}
    );
    // Provenance is written for a row that LANDED, including a parked
    // (engine-incompatible) one: the bytes are on disk, and the updates panel
    // must be able to say where they came from so a later upgrade can fix it.
    if (outcome.statusCode === 200) {
      recordPluginSource(row.id, {
        repo: row.repo,
        ...(row.subdir ? { subdir: row.subdir } : {}),
        method: row.method,
        ...(row.ref ? { ref: row.ref } : {}),
        ...(opts.ref ? { ref: opts.ref } : {}),
        version: prepared.version ?? row.version ?? '',
        installedAt: new Date().toISOString(),
      });
    }
    return outcome;
  } catch (err) {
    return { statusCode: 400, body: { status: 'error', error: err instanceof Error ? err.message : String(err) } };
  }
}
