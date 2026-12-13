export const RETRY_STATUS = 503 as const;

export type RetryBody = {
  error: string;
  retry: true;
};

export type WriteTransportOutcome<T> =
  | { kind: "ok"; data: T; status: number }
  | { kind: "unreachable"; error: string; cause: unknown }
  | { kind: "no_answer"; error: string; status: typeof RETRY_STATUS }
  | { kind: "refused"; error: string; data: T | null; status: number };

export function assertNever(value: never): never {
  throw new Error(`Unhandled write transport outcome: ${JSON.stringify(value)}`);
}

const errorText = (body: unknown): string | undefined =>
  body && typeof body === "object" && "error" in body && typeof (body as { error?: unknown }).error === "string"
    ? (body as { error: string }).error
    : undefined;

const retryFlag = (body: unknown): boolean | undefined =>
  body && typeof body === "object" && "retry" in body && typeof (body as { retry?: unknown }).retry === "boolean"
    ? (body as { retry: boolean }).retry
    : undefined;

export async function classifyWriteResponse<T>(
  response: Response,
  fallbackError: string,
  noAnswerError = "Jira didn't answer.",
): Promise<WriteTransportOutcome<T>> {
  const data = (await response.json().catch(() => null)) as T | null;
  if (response.status === RETRY_STATUS && retryFlag(data) !== false) {
    return {
      kind: "no_answer",
      error: errorText(data) ?? noAnswerError,
      status: RETRY_STATUS,
    };
  }
  if (!response.ok) {
    return {
      kind: "refused",
      error: errorText(data) ?? fallbackError,
      data,
      status: response.status,
    };
  }
  return { kind: "ok", data: data as T, status: response.status };
}

export type ReceiptProgress =
  | { state: "pending"; attempts: number; error: string | null }
  | { state: "unreachable" };

export async function fetchWriteEndpoint(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch = fetch,
  onAccepted?: () => void,
  onProgress?: (progress: ReceiptProgress) => void,
): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("X-Lira-Write-Id")) headers.set("X-Lira-Write-Id", crypto.randomUUID());
  let response = await fetchFn(url, { ...init, headers });
  const id = response.status === 202 ? response.headers.get("X-Lira-Write") : null;
  if (!id) return response;
  if (!/^[a-zA-Z0-9:_-]{1,160}$/.test(id)) throw new Error("Invalid server write receipt.");
  onAccepted?.();
  const statusURL = url.replace(/\/(?:issues\/[^/]+\/(?:ops|attachments)|boards\/\d+\/sprints)(?:\?.*)?$/, `/writes/${encodeURIComponent(id)}`);
  if (statusURL === url) throw new Error("Invalid write status route.");
  return pollWriteReceipt(statusURL, fetchFn, onProgress);
}

export async function pollWriteReceipt(
  statusURL: string,
  fetchFn: typeof fetch = fetch,
  onProgress?: (progress: ReceiptProgress) => void,
): Promise<Response> {
  // After durable acceptance, reconnect by receipt. Never resend the mutation or call it refused on a network failure.
  for (;;) {
    try {
      const response = await fetchFn(statusURL, { cache: "no-store" });
      if (response.status === 202) {
        const body = (await response.json().catch(() => null)) as { attempts?: unknown; error?: unknown } | null;
        onProgress?.({
          state: "pending",
          attempts: typeof body?.attempts === "number" ? body.attempts : 0,
          error: typeof body?.error === "string" ? body.error : null,
        });
      } else if (response.status !== 503) {
        return response;
      }
    } catch {
      /* The server still owns this write after a restart. */
      onProgress?.({ state: "unreachable" });
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
}

export async function sendWriteRequest<T>(
  url: string,
  init: RequestInit,
  options: {
    fallbackError?: string;
    fetchFn?: typeof fetch;
    ignoreUnreachable?: () => boolean;
    onAccepted?: () => void;
  } = {},
): Promise<WriteTransportOutcome<T>> {
  const { fallbackError = "Jira refused", fetchFn = fetch, ignoreUnreachable } = options;
  let response: Response;
  try {
    response = await fetchWriteEndpoint(url, init, fetchFn, options.onAccepted);
  } catch (cause) {
    if (ignoreUnreachable?.()) return new Promise<never>(() => {});
    return {
      kind: "unreachable",
      error: "Can't reach the Lira server.",
      cause,
    };
  }
  return classifyWriteResponse<T>(response, fallbackError);
}
