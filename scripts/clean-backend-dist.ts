// `tsc` never deletes an output whose source was renamed or removed, so a
// directory rename (forward-proxy/ → ingress-proxy/) leaves the OLD compiled
// tree in `backend/dist/` forever, sitting beside the new one. That stale copy
// still matches searches, still gets bundled into the desktop sidecar, and can
// be resolved by a stale import path. Clear the tree before every compile.
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
rmSync(join(root, 'backend', 'dist'), { recursive: true, force: true });
