import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CircuitBreaker, ErrorClassifier, UpstreamError } from '../../src/resilience/index.js';
import type { ErrorDiagnosis } from '../../src/resilience/types.js';

/**
 * Who owns a stated wait, and who owns an outage.
 *
 * `Retry-After` used to be read on exactly one status, so an upstream that
 * answered "503, come back in 45 seconds" lost its number and every transient
 * 408 / 425 lost theirs too. The number is now honored wherever it arrives —
 * but honoring it is NOT the same as reclassifying the answer. A 5xx stays on the
 * outage radius (the model breaker, switchable by `counting.serverErrors`)
 * because RFC 9110 §15.6.4 defines 503 as an endpoint that cannot serve, not as
 * a verdict on the credential that dialed it. Only 429 says quota, and only 429
 * gets the model-credential-scoped hard trip.
 *
 * 408 and 425 are the same argument from the other side: they say the REQUEST or
 * the transport was slow, so their blast radius stays the model-wide network
 * class, and their stated wait still rides through to the in-place sleep so the
 * gateway does not re-dial a busy upstream on a guess.
 *
 * The ladder is walked per status, so the ceiling
 * (`retry.inplace.maxRateLimitWaitMs`) and the floor
 * (`trip.rateLimit.minCooldownMs`) are proven rather than assumed.
 */

/** The status whose stated wait means "this credential is throttled". */
const THROTTLE_STATUS = 429;
/** Outage statuses: a wait they state is honored as a cooldown floor, never as
 *  a throttle. Includes 529, the vendor spelling for "you are over quota" — a
 *  real 529 sample has never been observed here, and an invented table of
 *  vendor codes is not evidence, so it rides the outage class with the rest. */
const SERVER_ERROR_STATUSES = [500, 502, 503, 504, 529] as const;
/** Statuses whose stated wait means "this request/transport was slow". */
const TRANSIENT_STATUSES = [408, 425] as const;
/** Permanent 5xx: fail over to another candidate instead of re-dialing this one. */
const PERMANENT_SERVER_STATUSES = [501, 505, 506, 507, 508, 510, 511] as const;
/** Above the 2000 ms in-place budget → hard trip on 429, the wait becomes a floor. */
const LONG_WAIT_S = 45;
/** Within the budget → transient burst, the same request is re-sent in place. */
const SHORT_WAIT_S = 1;

function classifyWithWait(status: number, retryAfterSeconds?: number): ErrorDiagnosis {
  // Neutral message: no quota/throttle wording, so ONLY the status and the
  // stated wait can move the classification.
  const err = new UpstreamError({
    message: `Upstream returned status ${status}`,
    status,
    provider: 'unit',
    modelId: 'wait-matrix-model',
    retryAfterSeconds,
  });
  return ErrorClassifier.classify(err, 'wait-matrix-model', 'unit');
}

function classifyWithBody(status: number | undefined, errorBody: string): ErrorDiagnosis {
  // `status` undefined = no transport-declared status at all, which is what a
  // plugin wire that never carried one looks like to the classifier.
  const err = new UpstreamError({
    message: status === undefined ? 'Upstream rejected the request' : `Upstream returned status ${status}`,
    status,
    errorBody,
    provider: 'unit',
    modelId: 'wait-matrix-model',
  });
  return ErrorClassifier.classify(err, 'wait-matrix-model', 'unit');
}

describe('Retry-After ladder — 429 owns the throttle path', () => {
  it('classifies a short 429 wait as an in-place retryable burst', () => {
    const d = classifyWithWait(THROTTLE_STATUS, SHORT_WAIT_S);
    assert.equal(d.category, 'RATE_LIMITED');
    assert.equal(d.retryAfterSeconds, SHORT_WAIT_S, 'a wait inside the budget is kept');
    assert.equal(d.hardTrip, false, 'a wait inside the budget is a burst');
    assert.equal(d.isInPlaceRetriable, true, 'a burst waits in place');
    assert.equal(d.networkCause, 'RATE_LIMIT_BURST');
    assert.equal(d.statusCode, THROTTLE_STATUS, 'the ledger records the real status');
  });

  it('treats a 429 wait past the budget as a hard trip whose floor is that wait', () => {
    const d = classifyWithWait(THROTTLE_STATUS, LONG_WAIT_S);
    assert.equal(d.category, 'RATE_LIMITED');
    assert.equal(d.hardTrip, true, `${LONG_WAIT_S}s exceeds the in-place budget`);
    assert.equal(d.minCooldownMs, LONG_WAIT_S * 1000, 'the stated wait is the floor');
    assert.equal(d.isInPlaceRetriable, false, 'too long to sleep out in place');
  });

  it('opens the breaker for exactly the wait 429 asked for', () => {
    let now = 1_000_000;
    const breaker = new CircuitBreaker('wait-matrix-model', 'unit', undefined, {}, () => now);
    breaker.recordFailure(classifyWithWait(THROTTLE_STATUS, LONG_WAIT_S));
    assert.equal(breaker.getState(), 'OPEN');
    assert.equal(breaker.getSnapshot().remainingCooldownMs, LONG_WAIT_S * 1000, 'cooldown length');
    // The model-credential is closed again only when the wait the provider asked for ends.
    now += LONG_WAIT_S * 1000 - 1;
    assert.equal(breaker.canExecute().allowed, false, 'still inside the stated wait');
    now += 1;
    assert.equal(breaker.canExecute().allowed, true, 'released at the stated wait');
  });
});

describe('Server errors keep the outage class when they state a wait', () => {
  it('counts a waiting 5xx as an outage whose number survives', () => {
    for (const status of SERVER_ERROR_STATUSES) {
      for (const wait of [SHORT_WAIT_S, LONG_WAIT_S]) {
        const d = classifyWithWait(status, wait);
        // Not a throttle: the radius stays model-wide and the class stays one an
        // operator can switch off, but the number is not thrown away.
        assert.equal(d.category, 'SERVICE_UNAVAILABLE', `status ${status} must stay an outage`);
        assert.equal(d.retryAfterSeconds, wait, `status ${status}: the wait survives`);
        assert.equal(d.hardTrip, false, `status ${status}: counted evidence, not a hard trip`);
        assert.equal(d.statusCode, status, `status ${status}: the ledger records the real status`);
      }
    }
  });

  it('is unmoved by retry wording or codes on a declared 5xx', () => {
    // The bodies a "throttled 503" is supposed to arrive with. None of them can
    // move a declared server error into the model-credential-scoped throttle class: prose is
    // not evidence of quota, and no vendor code table has been verified here.
    const claims = [
      '{"error":{"message":"Too many requests, please try again later","code":"RetryLater"}}',
      '{"error":{"message":"ThrottlingException: rate limit exceeded"}}',
      '{"error":{"code":"ThrottlingException","type":"server_error"}}',
      '{"error":{"status":"UNAVAILABLE","message":"Model is overloaded, retry later"}}',
      '{"error":{"message":"Service is busy right now, come back later"}}',
      // The vendor spelling for over quota on a 5xx — still an outage verdict.
      '{"error":{"code":"overloaded_error"}}',
    ];
    for (const status of SERVER_ERROR_STATUSES) {
      for (const body of claims) {
        const d = classifyWithBody(status, body);
        assert.equal(
          d.category,
          'SERVICE_UNAVAILABLE',
          `status ${status} with body ${body} must not become a throttle`
        );
        assert.equal(d.hardTrip, false, `status ${status} with body ${body}`);
      }
    }
  });

  it('keeps wording authority only for an answer that declared no status', () => {
    // Pinned as-is, not improved: a plugin wire that carries no status at all is
    // read by WORDING, exactly as it was before. The `status 503` inside that
    // text synthesizes a status for the ledger but must NOT count as a
    // transport-declared one, or the gate above could be satisfied by text.
    const d = classifyWithBody(undefined, '{"error":{"message":"Too many requests (status 503)"}}');
    assert.equal(d.category, 'RATE_LIMITED');
    assert.equal(d.statusCode, 503, 'the inferred status still rides on the diagnosis');
  });
});

describe('Transient network classes keep their number', () => {
  it('keeps 408 / 425 on the network class but carries their stated wait through', () => {
    for (const status of TRANSIENT_STATUSES) {
      for (const wait of [SHORT_WAIT_S, LONG_WAIT_S]) {
        const d = classifyWithWait(status, wait);
        // Not a throttle: the radius stays model-wide, and a slow request must
        // not cool one credential as if it burned a quota.
        assert.equal(d.category, 'SERVICE_UNAVAILABLE', `status ${status}`);
        assert.equal(d.hardTrip, false, `status ${status}: a stated wait is still counted evidence`);
        assert.equal(d.retryAfterSeconds, wait, `status ${status}: the sleep honors the number it was given`);
        assert.equal(d.isInPlaceRetriable, true, `status ${status}: transient waits retry in place`);
      }
    }
  });

  it('leaves a bare 5xx outage on the model-wide ladder (no wait, no directive)', () => {
    for (const status of SERVER_ERROR_STATUSES) {
      const d = classifyWithWait(status);
      assert.equal(d.category, 'SERVICE_UNAVAILABLE', `status ${status}: an unstated wait stays a fault`);
      assert.equal(d.retryAfterSeconds, undefined, `status ${status}`);
      assert.equal(d.hardTrip, false, `status ${status}`);
      assert.equal(d.isInPlaceRetriable, true, `status ${status}: transient 5xx retries in place`);
    }
  });

  it('never retries permanent 5xx in place, while still allowing failover', () => {
    for (const status of PERMANENT_SERVER_STATUSES) {
      const d = classifyWithWait(status);
      assert.equal(d.category, 'SERVICE_UNAVAILABLE', `status ${status}: an outage verdict`);
      assert.equal(d.isRetriable, true, `status ${status}: failover stays allowed`);
      assert.equal(d.isInPlaceRetriable, false, `status ${status}: no in-place retry`);
    }
  });
});
