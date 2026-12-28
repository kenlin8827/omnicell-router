/**
 * Pure domain logic for the sessions page: view-model derivation, formatting
 * helpers and timeline algorithms. No React, no DOM, no network — everything
 * here is directly unit-testable (`domain.test.ts`).
 */
export * from './metrics';
export * from './switch-timeline';
export * from './turns';
export * from './session-forest';
export * from './locate';
