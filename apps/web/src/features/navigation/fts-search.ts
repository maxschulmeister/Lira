import { useEffect, useState } from "react";
import { fetchApi } from "../../lib/profile";

const FTS_DEBOUNCE_MS = 40;
const FTS_LIMIT = 50;

/**
 * Queries the server's SQLite FTS5 index (`GET /api/fts-search`) for sub-millisecond full-text matches across
 * keys, titles, descriptions, comments, and labels — even before `/api/search-text` has finished hydrating client memory.
 * Fails silently offline or in mocked tests so local in-memory search always remains intact.
 */
export function useFtsSearch(query: string, enabled: boolean): string[] {
  const [result, setResult] = useState<{ query: string; keys: string[] }>({ query: "", keys: [] });
  const trimmed = query.trim();

  useEffect(() => {
    if (!enabled || trimmed.length < 2) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void fetchApi(`/api/fts-search?q=${encodeURIComponent(trimmed)}&limit=${FTS_LIMIT}`, {
        signal: controller.signal,
      })
        .then(async (res) => {
          if (!res.ok) return;
          const data = (await res.json().catch(() => null)) as { keys?: unknown } | null;
          if (!controller.signal.aborted && Array.isArray(data?.keys)) {
            setResult({
              query: trimmed,
              keys: data.keys.filter((k): k is string => typeof k === "string"),
            });
          }
        })
        .catch(() => {
          // Offline or aborted: local in-memory matching still covers the UI.
        });
    }, FTS_DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [trimmed, enabled]);

  return enabled && trimmed.length >= 2 && result.query === trimmed ? result.keys : [];
}
