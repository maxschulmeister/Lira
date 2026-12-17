/** Raw Chrome DevTools Protocol over Bun's WebSocket, for driving the packaged desktop app. */
export type CdpTarget = { id: string; type: string; url: string; webSocketDebuggerUrl: string };

export async function cdpTargets(debugPort: number): Promise<CdpTarget[]> {
  const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, { signal: AbortSignal.timeout(1_000) });
  return await response.json() as CdpTarget[];
}

type Reply = { id?: number; error?: unknown; result?: Record<string, unknown> };

export class Cdp {
  private readonly socket: WebSocket;
  private next = 1;
  private readonly waiting = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  closed = false;

  private constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.onclose = () => {
      this.closed = true;
      for (const { reject } of this.waiting.values()) reject(new Error("The DevTools connection closed."));
      this.waiting.clear();
    };
    this.socket.onmessage = (event) => {
      const message = JSON.parse(String(event.data)) as Reply;
      if (message.id === undefined) return;
      const waiter = this.waiting.get(message.id);
      this.waiting.delete(message.id);
      if (message.error) waiter?.reject(new Error(JSON.stringify(message.error)));
      else waiter?.resolve(message.result ?? {});
    };
  }

  static async attach(target: CdpTarget): Promise<Cdp> {
    const cdp = new Cdp(target.webSocketDebuggerUrl);
    await new Promise<void>((resolve, reject) => {
      cdp.socket.onopen = () => resolve();
      cdp.socket.onerror = () => reject(new Error(`Could not open DevTools for ${target.url}.`));
    });
    return cdp;
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<Record<string, unknown>> {
    if (this.closed) return Promise.reject(new Error("The DevTools connection closed."));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`DevTools ${method} timed out.`));
      }, timeoutMs);
      this.waiting.set(id, {
        resolve: (value) => (clearTimeout(timer), resolve(value)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const reply = await this.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }) as {
      result?: { value?: unknown };
      exceptionDetails?: { exception?: { description?: string } };
    };
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? JSON.stringify(reply.exceptionDetails));
    return reply.result?.value as T;
  }

  close(): void {
    this.socket.close();
  }
}

/** Polls `read` until it returns something other than undefined or false. */
export async function until<T>(read: () => Promise<T | undefined | false> | T | undefined | false, ms: number, label: string): Promise<T> {
  const end = Date.now() + ms;
  let last: unknown;
  while (Date.now() < end) {
    try {
      const value = await read();
      if (value !== undefined && value !== false) return value;
    } catch (error) {
      last = error;
    }
    await Bun.sleep(100);
  }
  throw new Error(`Timed out after ${ms} ms waiting for ${label}${last ? `: ${last instanceof Error ? last.message : String(last)}` : ""}.`);
}
