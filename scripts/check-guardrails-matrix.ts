/**
 * Runnable check for the guardrails matrix join/fold semantics
 * (cp-check minimum for frontend logic — this repo has no browser-test
 * runner). Run: `bun scripts/check-guardrails-matrix.ts` — exits non-zero
 * on any failed assertion.
 */
import {
  buildModelCredentialCards,
  effectiveState,
  effectiveCooldown,
  isTakenDown,
  isModelWideTrip,
  type ModelCredentialCard,
} from '../frontend/src/lib/guardrails-matrix';
import type { BreakerInfo, CredentialHealth } from '../frontend/src/lib/api';

let failures = 0;
const check = (name: string, cond: boolean) => {
  if (cond) console.log(`  ok  ${name}`);
  else {
    failures++;
    console.error(`FAIL  ${name}`);
  }
};

const snap = (over: Partial<BreakerInfo> & { modelId: string; provider: string }): BreakerInfo => ({
  state: 'CLOSED',
  consecutiveFailures: 0,
  totalRequests: 0,
  totalSuccesses: 0,
  totalFailures: 0,
  remainingCooldownMs: 0,
  currentCooldownMs: 0,
  halfOpenProbes: 0,
  ...over,
});

const acct = (over: Partial<CredentialHealth> & { id: string; providerId: string }): CredentialHealth => ({
  type: 'api',
  active: true,
  routable: true,
  suspect: false,
  disabled: false,
  openModelBreakers: 0,
  ...over,
});

const LABELS = { unnamed: '未命名', configKey: '配置密钥', machineLogin: '本机登录' };

// --- multi-credential cross + model-credential join ------------------------
{
  const model = snap({ modelId: 'zhipu/glm-4.5', provider: 'zhipu' });
  const mc = snap({ modelId: 'zhipu/glm-4.5', provider: 'zhipu', state: 'OPEN', remainingCooldownMs: 5000, keyHashPrefix: 'k1' });
  const cards = buildModelCredentialCards(
    [model],
    [mc],
    [acct({ id: 'a1', providerId: 'zhipu', label: 'Z-1 主力', keyHashPrefix: 'k1' }), acct({ id: 'a2', providerId: 'zhipu', keyHashPrefix: 'k2' })],
    [],
    LABELS
  );
  check('cross = models × credentials (2 cards)', cards.length === 2);
  const c1 = cards.find((c) => c.prefix === 'k1')!;
  const c2 = cards.find((c) => c.prefix === 'k2')!;
  check('labeled row keeps its label', c1.label === 'Z-1 主力');
  check('unlabeled row falls back to #prefix, never the credentialId', c2.label === '#k2');
  check('model-credential breaker joins its card (snapSource=model_credential)', c1.snap === mc && c1.snapSource === 'model_credential');
  check('healthy sibling has no snap but keeps modelSnap', c2.snap === undefined && c2.modelSnap === model);
  check('healthy sibling stays CLOSED (fold never paints)', effectiveState(c2) === 'CLOSED');
}
// --- unlabeled row prefers its masked key over the prefix --------------------
{
  const model = snap({ modelId: 'p/m', provider: 'p' });
  const cards = buildModelCredentialCards(
    [model],
    [],
    [acct({ id: 'a1', providerId: 'p', keyHashPrefix: 'k1', maskedKey: 'sk-••••1234' })],
    [],
    LABELS
  );
  check('unlabeled row with a masked key shows the masked key', cards[0].label === 'sk-••••1234');
}
// --- single-account real-prefix tuple joins the card -------------------------
{
  const model = snap({ modelId: 'p/y', provider: 'p' });
  const mc = snap({ modelId: 'p/y', provider: 'p', state: 'OPEN', remainingCooldownMs: 5000, keyHashPrefix: 'k1' });
  const cards = buildModelCredentialCards(
    [model],
    [mc],
    [acct({ id: 'a1', providerId: 'p', keyHashPrefix: 'k1' })],
    [],
    LABELS
  );
  check('single-account real-prefix tuple joins its card', cards.length === 1);
  check(
    'single-account card owns its tuple (snapSource=model_credential, snapPrefix=k1)',
    cards[0].snap === mc && cards[0].snapSource === 'model_credential' && cards[0].snapPrefix === 'k1'
  );
  check('single-account card state reads the tuple directly', effectiveState(cards[0]) === 'OPEN');
}
// --- model fold is CONTEXT, never painted onto cards -------------------------
{
  const model = snap({ modelId: 'p/x', provider: 'p', state: 'OPEN', remainingCooldownMs: 9000 });
  const cards = buildModelCredentialCards(
    [model],
    [],
    [acct({ id: 'a1', providerId: 'p', keyHashPrefix: 'k1' }), acct({ id: 'a2', providerId: 'p', keyHashPrefix: 'k2' })],
    [],
    LABELS
  );
  // A model fold OPEN with NO tuple breakers means nothing failed on these
  // credentials yet — the cards must stay healthy (the old fold-painting made
  // one credential's trip look like every credential tripped).
  check('model fold alone never trips model-credential cards', cards.every((c) => effectiveState(c) === 'CLOSED'));
  check('cooldown never folds from the model breaker', cards.every((c) => effectiveCooldown(c) === 0));
  check('cards still carry the fold for context', cards.every((c) => c.modelSnap === model));
}

// --- single-credential mirror ----------------------------------------------
{
  const model = snap({ modelId: 'p/y', provider: 'p', state: 'HALF_OPEN' });
  const cards = buildModelCredentialCards([model], [], [acct({ id: 'a1', providerId: 'p', keyHashPrefix: 'k1' })], [], LABELS);
  check('chain of 1 mirrors the model breaker', cards[0].snap === model && cards[0].snapSource === 'model-mirror');
  check('mirror state reads through to the card', effectiveState(cards[0]) === 'HALF_OPEN');
}

// --- sentinel '' tuple never joins a real-prefix card -----------------------
{
  const model = snap({ modelId: 'p/s', provider: 'p', state: 'OPEN' });
  const sentinel = snap({ modelId: 'p/s', provider: 'p', state: 'OPEN', keyHashPrefix: '' });
  const cards = buildModelCredentialCards(
    [model],
    [sentinel],
    [acct({ id: 'a1', providerId: 'p', keyHashPrefix: 'k1' })],
    [],
    LABELS
  );
  const k1 = cards.find((c) => c.prefix === 'k1')!;
  check(
    'sentinel tuple does not join the real-prefix card',
    k1.snapSource === 'model-mirror' && k1.snapPrefix === undefined && k1.snap === model
  );
}

// --- chainless provider: synthetic config-key column -------------------------
{
  const model = snap({ modelId: 'm/z', provider: 'm' });
  const cards = buildModelCredentialCards([model], [], [], [], LABELS);
  check('chainless model gets one synthetic card', cards.length === 1 && cards[0].synthetic);
  check('synthetic label is 配置密钥', cards[0].label === '配置密钥');
}

// --- orphan breaker: inline chain head vs rotated key ------------------------
{
  const orphan = snap({ modelId: 'p/x', provider: 'p', state: 'OPEN', keyHashPrefix: 'k9' });
  const inline = buildModelCredentialCards([], [orphan], [], [{ provider: 'p', keyHashPrefix: 'k9' }], LABELS);
  check('orphan prefix in the credential directory ⇒ 配置密钥', inline[0].label === '配置密钥' && !inline[0].unmatched);
  const rotated = buildModelCredentialCards([], [orphan], [], [], LABELS);
  check('orphan prefix nowhere known ⇒ bare #hash + unmatched', rotated[0].label === '#k9' && rotated[0].unmatched === true);
}

// --- orphan keeps its model breaker fold ------------------------------------
{
  const model = snap({ modelId: 'q/x', provider: 'q', state: 'CLOSED' });
  const orphan = snap({ modelId: 'q/x', provider: 'q', state: 'OPEN', keyHashPrefix: 'k7' });
  const cards = buildModelCredentialCards([model], [orphan], [], [], LABELS);
  const mcCard = cards.find((c: ModelCredentialCard) => c.prefix === 'k7')!;
  check('orphan card owns its tuple (snapSource=model_credential)', mcCard.snapSource === 'model_credential' && mcCard.snap === orphan);
  check('orphan card attaches the model breaker for folding', mcCard.modelSnap === model && effectiveState(mcCard) === 'OPEN');
}

// --- takedown dimension is independent of breaker state ---------------------
{
  const healthy = { snap: undefined, disabled: false, suspect: false };
  const taken = { snap: undefined, disabled: true, suspect: false };
  const suspect = { snap: undefined, disabled: false, suspect: true };
  const tripped = { snap: { state: 'OPEN' }, disabled: false, suspect: false };
  check('isTakenDown: disabled or suspect, regardless of breaker state',
    isTakenDown(taken as never) && isTakenDown(suspect as never) && !isTakenDown(healthy as never) && !isTakenDown(tripped as never));
  check('effectiveState ignores takedown (pure tuple truth)', effectiveState(taken as never) === 'CLOSED' && effectiveState(tripped as never) === 'OPEN');
}

// --- a provider-credential-scope trip never reads as a model-level takedown ---
{
  const accts = [
    acct({ id: 'a1', providerId: 'p', keyHashPrefix: 'k1' }),
    acct({ id: 'a2', providerId: 'p', keyHashPrefix: 'k2' }),
  ];
  // The fold is the worst tuple, so a provider-credential-scoped trip on k1 raises it —
  // but it is NOT a model-layer trip: the healthy sibling card must not render
  // "model-level", and its action must stay a card-scoped trip.
  const fold = snap({ modelId: 'p/x', provider: 'p', state: 'OPEN', scope: 'provider_credential' });
  const mc = snap({ modelId: 'p/x', provider: 'p', state: 'OPEN', keyHashPrefix: 'k1', scope: 'provider_credential' });
  const cards = buildModelCredentialCards([fold], [mc], accts, [], LABELS);
  check('provider-credential-scope fold is never model-wide', cards.every((c) => !isModelWideTrip(c)));
  const sibling = cards.find((c) => c.prefix === 'k2')!;
  check('healthy sibling stays CLOSED under a provider-credential-scope fold', effectiveState(sibling) === 'CLOSED' && !isModelWideTrip(sibling));

  // A genuine model-scope trip (every tuple carries the label) does qualify.
  const modelFold = snap({ modelId: 'p/x', provider: 'p', state: 'OPEN', scope: 'model' });
  const wide = buildModelCredentialCards([modelFold], [], accts, [], LABELS);
  check('model-scope fold is model-wide', wide.every((c) => isModelWideTrip(c)));

  // A provider-scope fold (host-level takedown) reads as model-wide too.
  const providerFold = snap({ modelId: 'p/x', provider: 'p', state: 'OPEN', scope: 'provider' });
  const hostWide = buildModelCredentialCards([providerFold], [], accts, [], LABELS);
  check('provider-scope fold is model-wide', hostWide.every((c) => isModelWideTrip(c)));
}

// --- triple identity: same fingerprint under two providers stays two tuples --
{
  const pModel = snap({ modelId: 'p/a', provider: 'p' });
  const qModel = snap({ modelId: 'q/b', provider: 'q' });
  const accts = [
    acct({ id: 'a1', providerId: 'p', keyHashPrefix: 'k1', label: 'p-key' }),
    acct({ id: 'a2', providerId: 'q', keyHashPrefix: 'k1', label: 'q-key' }),
  ];
  const pTrip = snap({ modelId: 'p/a', provider: 'p', state: 'OPEN', keyHashPrefix: 'k1' });
  const cards = buildModelCredentialCards([pModel, qModel], [pTrip], accts, [], LABELS);
  check('same fingerprint under two providers yields 2 cards', cards.length === 2);
  const pCard = cards.find((c) => c.provider === 'p')!;
  const qCard = cards.find((c) => c.provider === 'q')!;
  check(
    'provider-scoped join: p card owns the tripped tuple, q card stays healthy',
    pCard.snap === pTrip && effectiveState(pCard) === 'OPEN' && qCard.snapSource === 'model-mirror' && effectiveState(qCard) === 'CLOSED'
  );
  check('card keys differ across providers for the same fingerprint', pCard.key !== qCard.key);
  // A tuple whose provider does not own the model neither joins the model's card nor disappears.
  const foreign = snap({ modelId: 'p/a', provider: 'q', state: 'OPEN', keyHashPrefix: 'k1' });
  const foreignCards = buildModelCredentialCards([pModel], [foreign], accts, [], LABELS);
  const pOnly = foreignCards.find((c) => c.provider === 'p')!;
  const orphan = foreignCards.find((c) => c.provider === 'q')!;
  check('provider-mismatched tuple never joins the model card', pOnly.snap === pModel && pOnly.snapSource === 'model-mirror');
  check('provider-mismatched tuple surfaces as its own card', !!orphan && orphan.snap === foreign);
}

// --- orphan credential lookup is provider-scoped -----------------------------
{
  const orphan = snap({ modelId: 'p/x', provider: 'p', state: 'OPEN', keyHashPrefix: 'k9' });
  const otherProviderRow = acct({
    id: 'q1',
    providerId: 'q',
    keyHashPrefix: 'k9',
    label: 'q-key',
    disabled: true,
    suspect: true,
  });
  const cards = buildModelCredentialCards([], [orphan], [otherProviderRow], [], LABELS);
  check(
    'orphan never borrows a same-fingerprint row from another provider',
    cards[0].label === '#k9' &&
      cards[0].unmatched === true &&
      cards[0].disabled === false &&
      cards[0].suspect === false &&
      cards[0].credentialId === undefined
  );
}

if (failures > 0) {
  console.error(`\n${failures} assertion(s) FAILED`);
  process.exit(1);
}
console.log('\nall guardrails-matrix checks passed');
