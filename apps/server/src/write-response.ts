import { localOnly, type LocalHandler } from "@lira/shared/local-request";
import { RETRY_STATUS, type RetryBody } from "@lira/shared/write-transport";

export function writesDisabledResponse(): Response {
  return Response.json({ error: "Jira writes are disabled for this site." }, { status: 403 });
}

export function localWritableOnly<R extends Request>(
  canWrite: () => boolean,
  handler: (req: R) => Response | Promise<Response>,
): LocalHandler<R> {
  return localOnly((req: R) => (canWrite() ? handler(req) : writesDisabledResponse()));
}

export function retryWriteResponse(error = "Jira didn't answer."): Response {
  const body: RetryBody = { error, retry: true };
  return Response.json(body, { status: RETRY_STATUS });
}

export function writeJsonResponse<T extends { error?: string; retry?: boolean }>(
  result: T,
  refusedStatus = 422,
): Response {
  return Response.json(result, {
    status: result.retry ? RETRY_STATUS : result.error ? refusedStatus : 200,
  });
}
