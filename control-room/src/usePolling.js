import { useEffect, useRef, useState } from "react";

/** Calls `fetcher` now and every `intervalMs`; keeps the last good data on errors. */
export function usePolling(fetcher, intervalMs, enabled = true) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const ref = useRef(fetcher);
  ref.current = fetcher;

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    let timer;
    const run = async () => {
      try {
        const d = await ref.current();
        if (!cancelled) { setData(d); setError(null); }
      } catch (e) {
        if (!cancelled) setError(e);
      }
      if (!cancelled) timer = setTimeout(run, intervalMs);
    };
    run();
    return () => { cancelled = true; clearTimeout(timer); };
  }, [intervalMs, enabled]);

  return { data, error };
}
