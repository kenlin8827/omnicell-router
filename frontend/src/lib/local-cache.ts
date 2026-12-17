import { api, type LocalEnginesResponse, type LocalModelsListResponse } from './api';

/**
 * Last-answer memory for the reads EVERY local page makes (`/models`,
 * `/engines`). Two jobs, both display-only:
 *
 *  1. **Paint on the first frame.** A page that already saw an answer this tab
 *     renders it immediately on revisit and revalidates behind it, instead of a
 *     blank loading state every navigation.
 *  2. **One request per concurrent read.** The market row-state poll, the
 *     installed page and the run page all read the same registry; callers that
 *     overlap join the in-flight request instead of issuing their own.
 *
 * Every read still goes to the gateway (no staleTime): a page always ends on
 * the current answer; the memory only removes the empty frame in between.
 */
const memory = new Map<string, unknown>();
const inflight = new Map<string, Promise<unknown>>();

export function peekLocal<T>(key: string): T | undefined {
  return memory.get(key) as T | undefined;
}

export function rememberLocal<T>(key: string, value: T): void {
  memory.set(key, value);
}

export function readLocal<T>(key: string, fetcher: () => Promise<T>): Promise<T> {
  const shared = inflight.get(key) as Promise<T> | undefined;
  if (shared) return shared;
  const flight = fetcher().then((value) => {
    memory.set(key, value);
    return value;
  });
  inflight.set(key, flight);
  const clear = () => {
    if (inflight.get(key) === flight) inflight.delete(key);
  };
  flight.then(clear, clear);
  return flight;
}

export const LOCAL_MODELS_KEY = 'local-models:models';
export const LOCAL_ENGINES_KEY = 'local-models:engines';

export const readLocalModels = (): Promise<LocalModelsListResponse> =>
  readLocal(LOCAL_MODELS_KEY, () => api.getLocalModels());
export const readLocalEngines = (): Promise<LocalEnginesResponse> =>
  readLocal(LOCAL_ENGINES_KEY, () => api.getLocalEngines());
export const peekLocalModels = (): LocalModelsListResponse | undefined => peekLocal(LOCAL_MODELS_KEY);
export const peekLocalEngines = (): LocalEnginesResponse | undefined => peekLocal(LOCAL_ENGINES_KEY);
