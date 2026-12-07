import type {
  EngineCatalog,
  EngineCatalogFamily,
  EngineCatalogFile,
  EngineCatalogModel,
  EngineCatalogTag,
} from '../engine-runtime.js';
import { fetchHfRepoInfo, listHfOrgModels } from '../hf.js';
import { BASALT_CATALOG } from './catalog.js';

/**
 * The vendor publishes its packs under ONE Hub owner (`jesdga/*`), and each
 * repository is one model line whose `.basalt` files are the sizes. Anchoring
 * the market on that owner instead of a committed list is what keeps a new
 * vendor upload reachable without a gateway release.
 *
 * The committed `BASALT_CATALOG` is not replaced, it changes job:
 *
 * - **Enrichment.** The Hub knows sizes, digests and a license; it does not know
 *   that a family is chat/code/reasoning, or how to phrase a row. A curated
 *   entry keyed by repository supplies that copy (and the license only when the
 *   card states none — a relicense must not be masked by a stale table).
 * - **Offline fallback.** A machine behind a dead proxy, or a Hub that answers
 *   nothing usable, still gets the pinned table rather than an empty tab. The
 *   `version` string says which of the two the operator is looking at.
 *
 * Anything the Hub reports that the curated table does not mention is still a
 * row: that is the whole point of anchoring on the owner.
 */

/** The owner whose repositories are the vendor's packs. */
export const BASALT_OWNER = 'jesdga';

/** How many repositories one read may consider (the owner publishes ~12). */
const ORG_LIMIT = 100;
/** Repo-info reads in flight — an anonymous Hub quota is shared per host. */
const REPO_CONCURRENCY = 4;

/** One pack a repository publishes. */
interface LivePack {
  repo: string;
  revision?: string;
  path: string;
  size: number;
  sha256: string;
  lastModified?: string;
  /** The repository card's license — a fact the Hub ships with the bytes, so it
   *  is fresher than the committed copy (a relicense must not be masked). */
  license?: string;
}

/** Copy the committed table already wrote for a repository, keyed by repo. */
function curatedCopy(): Map<string, { title: string; by: string; about: string; license?: string; tags?: EngineCatalogTag[] }> {
  const copy = new Map<string, { title: string; by: string; about: string; license?: string; tags?: EngineCatalogTag[] }>();
  for (const family of BASALT_CATALOG.families) {
    for (const model of family.models) {
      if (copy.has(model.repo.toLowerCase())) continue;
      copy.set(model.repo.toLowerCase(), {
        title: family.title,
        by: family.by,
        about: family.about,
        ...(family.license ? { license: family.license } : {}),
        ...(family.tags ? { tags: family.tags } : {}),
      });
    }
  }
  return copy;
}

/** `Qwen3.8-Flash-Next-Basalt` → `Qwen3.8-Flash-Next`. */
function vendorTitle(repo: string): string {
  const name = repo.slice(repo.lastIndexOf('/') + 1);
  return name.replace(/[-_.]basalt$/i, '') || name;
}

/** `Qwen3.8-Flash-Next-Basalt` → `qwen3.8-flash-next` (stable family id). */
function familyIdOf(repo: string): string {
  return vendorTitle(repo)
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** `/org/Repo/path/Model-UD-Q4_K_XL.basalt` → `Model-UD-Q4_K_XL`. */
function packIdOf(filePath: string): string {
  const base = filePath.slice(filePath.lastIndexOf('/') + 1);
  return base.replace(/\.basalt$/i, '');
}

/** What one owner read produced: the packs it saw, and which repositories it
 *  asked about. */
interface OwnerRead {
  packs: LivePack[];
  /** Repositories the owner's listing named (lowercased). */
  listed: Set<string>;
  /** Repositories the Hub answered with a card (lowercased). */
  answered: Set<string>;
}

/**
 * Read the owner's repositories and turn every `.basalt` file into a catalog
 * size. One repo's failed read is skipped, not fatal — a 20-repo owner must not
 * lose nineteen rows to one 404. `answered` names the repositories the Hub DID
 * answer about, so a repository it did not (a budget that ran out, a 500) can
 * keep its committed rows instead of vanishing from the market.
 */
async function readOwner(owner: string, signal?: AbortSignal): Promise<OwnerRead> {
  const repos = await listHfOrgModels(owner, ORG_LIMIT, signal);
  const packs: LivePack[] = [];
  const listed = new Set(repos.map((repo) => repo.id.toLowerCase()));
  const answered = new Set<string>();
  const queue = [...repos];
  const worker = async (): Promise<void> => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      try {
        const info = await fetchHfRepoInfo(next.id, signal);
        answered.add(next.id.toLowerCase());
        for (const file of info.files) {
          if (!/\.basalt$/i.test(file.path) || !file.sha256 || file.size <= 0) continue;
          packs.push({
            repo: next.id,
            ...(info.sha ? { revision: info.sha } : {}),
            path: file.path,
            size: file.size,
            sha256: file.sha256,
            ...(info.lastModified ? { lastModified: info.lastModified } : {}),
            ...(info.license ? { license: info.license } : {}),
          });
        }
      } catch {
        // One unreadable repository is not the owner's answer.
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(REPO_CONCURRENCY, queue.length) }, worker));
  return { packs, listed, answered };
}

function toFamily(packs: LivePack[], copy: ReturnType<typeof curatedCopy>): EngineCatalogFamily | null {
  const first = packs[0];
  if (!first) return null;
  const curated = copy.get(first.repo.toLowerCase());
  const title = curated?.title ?? vendorTitle(first.repo);
  const license = first.license ?? curated?.license;
  const models: EngineCatalogModel[] = packs
    .slice()
    .sort((a, b) => b.size - a.size)
    .map((pack) => {
      const file: EngineCatalogFile = { path: pack.path, size: pack.size, sha256: pack.sha256, role: 'pack' };
      return {
        id: packIdOf(pack.path),
        about: `${title} · ${packIdOf(pack.path)}`,
        repo: pack.repo,
        ...(pack.revision ? { revision: pack.revision } : {}),
        files: [file],
        anchor: pack.path,
        downloadBytes: pack.size,
        requires: ['nvidia', 'nvidia-blackwell'],
      };
    });
  return {
    id: familyIdOf(first.repo),
    title,
    by: curated?.by ?? vendorTitle(first.repo).split(/[-_. ]/)[0] ?? BASALT_OWNER,
    about: curated?.about ?? `${title}, converted to Basalt packs by ${BASALT_OWNER}.`,
    ...(license ? { license } : {}),
    ...(curated?.tags ? { tags: curated.tags } : {}),
    layout: { kind: 'ready-pack', roles: ['pack'] },
    models,
  };
}

/** The date the live read ran, for the console's table badge. */
function readStamp(): string {
  return new Date().toISOString().slice(0, 10);
}

/** The whole owner read, not one request: 12 repos four at a time would
 *  otherwise hold the market tab for a minute on a bad network. */
const BUDGET_MS = 20_000;

/**
 * Basalt's market table: the vendor owner's live listing, enriched by the
 * committed copy, with the committed table as the offline fallback.
 *
 * Curated families keep their committed ORDER (a stable table of contents
 * across reloads); repositories the owner published later follow, newest
 * upload first.
 */
export async function basaltLiveCatalog(signal?: AbortSignal): Promise<EngineCatalog> {
  const budget = AbortSignal.timeout(BUDGET_MS);
  const combined = signal ? AbortSignal.any([signal, budget]) : budget;
  let read: OwnerRead;
  try {
    read = await readOwner(BASALT_OWNER, combined);
  } catch {
    // The owner listing itself failed: the committed table is the answer.
    return BASALT_CATALOG;
  }
  const { packs, listed, answered } = read;

  const copy = curatedCopy();
  const grouped = new Map<string, LivePack[]>();
  for (const pack of packs) {
    const group = grouped.get(pack.repo);
    if (group) group.push(pack);
    else grouped.set(pack.repo, [pack]);
  }

  const curatedOrder = new Map<string, number>();
  for (const family of BASALT_CATALOG.families) {
    for (const model of family.models) {
      if (!curatedOrder.has(model.repo.toLowerCase())) curatedOrder.set(model.repo.toLowerCase(), curatedOrder.size);
    }
  }
  const repos = [...grouped.keys()].sort((a, b) => {
    const left = curatedOrder.get(a.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    const right = curatedOrder.get(b.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
    if (left !== right) return left - right;
    const newest = (grouped.get(b)?.[0]?.lastModified ?? '').localeCompare(grouped.get(a)?.[0]?.lastModified ?? '');
    return newest || a.localeCompare(b);
  });

  const families: EngineCatalogFamily[] = [];
  for (const repo of repos) {
    const family = toFamily(grouped.get(repo) ?? [], copy);
    if (family && !families.some((row) => row.id === family.id)) families.push(family);
  }
  // A family the live read did not produce is restored from the committed table
  // unless the owner ANSWERED about that repo and it carries no pack: a 500, a
  // budget that ran out, or a repo this owner never lists (a curated family
  // published from another account) keeps its rows, while a card with no
  // `.basalt` file is the vendor telling us the pack is gone.
  for (const family of BASALT_CATALOG.families) {
    const repo = family.models[0]?.repo.toLowerCase();
    if (!repo) continue;
    if (listed.has(repo) && answered.has(repo)) continue;
    if (families.some((row) => row.id === family.id)) continue;
    families.push(structuredClone(family));
  }
  if (families.length === 0) return BASALT_CATALOG;
  return { version: `${BASALT_OWNER}/${readStamp()}`, families };
}
