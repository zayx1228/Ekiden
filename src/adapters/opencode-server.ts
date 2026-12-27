import { randomBytes } from "node:crypto";
import { createInterface } from "node:readline";

import { z } from "zod";

import { Child } from "../process.js";
import { AgentFailure, failureKind, transportError } from "./types.js";

const eventSchema = z.object({
  id: z.string().optional(),
  type: z.string(),
  data: z.record(z.string(), z.unknown()).default({}),
});
export type OpenEvent = z.infer<typeof eventSchema>;

export function bounded(signal: AbortSignal, ms = 9000): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(ms)]);
}

export async function* readEvents(stream: ReadableStream<Uint8Array>): AsyncGenerator<OpenEvent> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) return;
      buffer += decoder.decode(next.value, { stream: true });
      let boundary = /\r?\n\r?\n/.exec(buffer);
      while (boundary) {
        const frame = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        const data = frame
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data.length) {
          const parsed = eventSchema.safeParse(JSON.parse(data));
          if (parsed.success) yield parsed.data;
        }
        boundary = /\r?\n\r?\n/.exec(buffer);
      }
      if (buffer.length > 2_000_000) throw new Error("OpenCode event frame exceeds limit");
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export class OpenCodeServer {
  private constructor(
    private readonly child: Child,
    private readonly base: URL,
    private readonly cwd: string,
    private readonly auth: string,
  ) {}

  static async open(
    bin: string,
    cwd: string,
    signal: AbortSignal,
    env = process.env,
  ): Promise<OpenCodeServer> {
    signal.throwIfAborted();
    const password = randomBytes(24).toString("base64url");
    const child = new Child(
      bin,
      ["serve", "--stdio", "--port", "0", "--hostname", "127.0.0.1"],
      cwd,
      {
        ...env,
        OPENCODE_PASSWORD: password,
        OPENCODE_DISABLE_AUTOUPDATE: "true",
      },
    );
    child.process.stderr.resume();
    const lines = createInterface({ input: child.process.stdout });
    const startup = bounded(signal, 12_000);
    const ready = Promise.withResolvers<URL>();
    const abort = () => ready.reject(startup.reason);
    startup.addEventListener("abort", abort, { once: true });
    if (startup.aborted) abort();
    lines.on("line", (line) => {
      try {
        const payload = z.object({ url: z.url() }).parse(JSON.parse(line));
        const url = new URL(payload.url);
        if (
          url.protocol === "http:" &&
          url.hostname === "127.0.0.1" &&
          url.port &&
          !url.username &&
          !url.password
        ) {
          ready.resolve(url);
        }
      } catch {
        /* Startup may emit unrelated log lines. */
      }
    });
    void child.closed.then(
      () => ready.reject(new Error("OpenCode server exited during startup")),
      ready.reject,
    );
    try {
      return new OpenCodeServer(
        child,
        await ready.promise,
        cwd,
        "Basic " + Buffer.from("opencode:" + password).toString("base64"),
      );
    } catch (error) {
      throw new AgentFailure(
        transportError(error) ? "transport" : "unavailable",
        "OpenCode server did not start: " + (error as Error).message,
        await child.stop(),
        true,
      );
    } finally {
      startup.removeEventListener("abort", abort);
      lines.close();
      child.process.stdout.resume();
    }
  }

  private resource(path: string, query?: Record<string, string>): URL {
    const url = new URL(path, this.base);
    url.searchParams.set("location[directory]", this.cwd);
    for (const [key, value] of Object.entries(query ?? {})) url.searchParams.set(key, value);
    return url;
  }

  async call(
    path: string,
    method: string,
    signal: AbortSignal,
    body?: object,
    query?: Record<string, string>,
    timeoutMs?: number,
  ): Promise<unknown> {
    const response = await fetch(this.resource(path, query), {
      method,
      redirect: "error",
      signal: bounded(signal, timeoutMs),
      headers: {
        Authorization: this.auth,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok)
      throw openCodeFailure(method, path, response.status, await response.json().catch(() => null));
    if (response.status === 204) return undefined;
    return (await response.json()) as unknown;
  }

  async events(signal: AbortSignal): Promise<AsyncGenerator<OpenEvent>> {
    const response = await fetch(this.resource("/api/event"), {
      signal,
      redirect: "error",
      headers: { Authorization: this.auth, Accept: "text/event-stream" },
    });
    if (!response.ok || !response.body)
      throw new AgentFailure("unavailable", "OpenCode event stream unavailable");
    return readEvents(response.body);
  }

  async close(force = false): Promise<boolean> {
    return this.child.stop(force ? 0 : 700);
  }
}

export function openCodeFailure(
  method: string,
  path: string,
  status: number,
  detail: unknown,
): AgentFailure {
  const kind = failureKind(detail);
  if (
    method === "GET" &&
    /^\/api\/session\/ses_[^/]+$/.test(path) &&
    kind === "unknown" &&
    (status === 404 ||
      status === 410 ||
      (status === 409 && /\bsession[^\n]{0,100}\barchived\b/i.test(JSON.stringify(detail))))
  ) {
    return new AgentFailure(
      "session_missing",
      "OpenCode saved session is missing or archived",
      true,
      true,
    );
  }
  return new AgentFailure(
    [401, 403, 429].includes(status) || kind === "unknown" ? failureKind(String(status)) : kind,
    "OpenCode " + method + " " + path.replace(/ses_[^/]+/g, ":id") + " returned HTTP " + status,
  );
}
