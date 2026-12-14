import { SECTION_MOVES_V17, type DiskConfigV17 } from './v16-to-v17.js';
import type { SectionMove } from '../layout.js';
import type { Migration } from '../schema.js';

export const SECTION_MOVES_V18: ReadonlyArray<SectionMove> =
  SECTION_MOVES_V17.filter(([disk]) => disk !== 'protocol.responses');

export type DiskConfigV18 = Omit<DiskConfigV17, 'protocol'> & {
  protocol?: Omit<NonNullable<DiskConfigV17['protocol']>, 'responses'>;
};

export const migrationV17ToV18: Migration = {
  from: 17,
  to: 18,
  warn: ['schemaVersion 18 removes protocol.responses.persist. Responses continuation is always persisted when the request allows storage.'],
  migrate: (raw) => {
    const protocol = raw.protocol;
    if (!protocol || typeof protocol !== 'object' || !Object.hasOwn(protocol, 'responses')) return { ...raw };
    const { responses: _retired, ...remaining } = protocol as Record<string, unknown>;
    const next = { ...raw };
    if (Object.keys(remaining).length) next.protocol = remaining;
    else delete next.protocol;
    return next;
  },
};
