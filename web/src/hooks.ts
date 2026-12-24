import { useCallback, useEffect, useRef, useState, type DependencyList } from "react";

import { errorText } from "./api.ts";

/** Something the page read over REST, and why it could not be when it could not. */
export interface Resource<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  /** Read it again; the last data stays on the page meanwhile. */
  reload: () => void;
  /** Put a newer value (a live event, an action's answer) in place without a request. */
  set: (next: T | null | ((current: T | null) => T | null)) => void;
}

/**
 * Read something when the component mounts and whenever `deps` change. An
 * answer to an older read, or one that arrives after the component left, is
 * dropped. A failure is always in `error`: a page shows it (see `Problems`).
 */
export function useResource<T>(load: (signal: AbortSignal) => Promise<T>, deps: DependencyList): Resource<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const inFlight = useRef<AbortController | null>(null);
  const loadRef = useRef(load);
  loadRef.current = load;

  const reload = useCallback(() => {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setLoading(true);
    loadRef.current(controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        setData(result);
        setError(null);
        setLoading(false);
      },
      (cause: unknown) => {
        if (controller.signal.aborted) return;
        setError(errorText(cause));
        setLoading(false);
      },
    );
  }, []);

  useEffect(() => {
    reload();
    return () => inFlight.current?.abort();
    // The caller's `deps` say what the read depends on.
  }, deps);

  return { data, error, loading, reload, set: setData };
}

/** Something the Operator asked for: whether it is running, and why the last one failed. */
export interface Action {
  busy: boolean;
  error: string | null;
  /** Run it; answers whether it worked. The failure is in `error`, never thrown. */
  run: (action: () => Promise<void>) => Promise<boolean>;
  fail: (message: string | null) => void;
}

/** The busy flag and the error of a page's actions. */
export function useAction(): Action {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = useCallback(async (action: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      await action();
      return true;
    } catch (cause) {
      setError(errorText(cause));
      return false;
    } finally {
      setBusy(false);
    }
  }, []);
  return { busy, error, run, fail: setError };
}
