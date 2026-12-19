import { z } from "zod";
import type { Environment } from "./config.js";
export class ToolError extends Error {}
type Query = Record<string, string | number | undefined>;
type Path = (string | number)[];
function json(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    throw new ToolError("Invalid AKHQ JSON response");
  }
}
async function read(response: Response) {
  if (!response.body) throw new ToolError("Empty AKHQ response");
  const decoder = new TextDecoder();
  let size = 0,
    text = "";
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 8 * 1024 * 1024)
      throw new ToolError("AKHQ response exceeds 8 MiB. Narrow the query.");
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}
export class Api {
  private readonly headers: Record<string, string> = {};
  private readonly signal: AbortSignal;
  private readonly root: string;
  constructor(env: Environment, signal: AbortSignal) {
    this.signal = AbortSignal.any([signal, AbortSignal.timeout(30000)]);
    this.root = env.baseUrl + "/api/";
    const a = env.auth;
    if (a.type === "basic")
      this.headers.Authorization =
        "Basic " +
        Buffer.from(a.username + ":" + a.password).toString("base64");
    if (a.type === "bearer") this.headers.Authorization = "Bearer " + a.token;
  }
  private async request(
    path: Path,
    query: Query = {},
    body?: unknown,
    stream = false,
  ) {
    const url = new URL(
      this.root +
        path
          .map((x) => {
            if (!String(x) || x === "." || x === "..")
              throw new ToolError("Invalid path segment");
            return encodeURIComponent(x);
          })
          .join("/"),
    );
    for (const [k, v] of Object.entries(query))
      if (v !== undefined) url.searchParams.set(k, String(v));
    const headers = {
      ...this.headers,
      Accept: stream ? "text/event-stream" : "application/json",
    };
    const response = await fetch(url, {
      headers:
        body === undefined
          ? headers
          : { ...headers, "Content-Type": "application/json" },
      signal: this.signal,
      redirect: "manual",
      method: body === undefined ? "GET" : "POST",
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      const hint =
        response.status === 401
          ? "Authentication required. Refresh credentials outside MCP and restart."
          : response.status === 403
            ? "Forbidden by AKHQ. Check permissions."
            : response.status === 404
              ? "Resource or REST route unavailable. Check AKHQ version."
              : "AKHQ request failed.";
      throw new ToolError("HTTP " + response.status + ": " + hint);
    }
    const ct = response.headers.get("content-type") ?? "";
    if (!ct.includes(stream ? "text/event-stream" : "json")) {
      await response.body?.cancel();
      throw new ToolError(
        "Unexpected AKHQ content type. Check the API URL and login.",
      );
    }
    return read(response);
  }
  async get<T extends z.ZodTypeAny>(
    schema: T,
    path: Path,
    q?: Query,
  ): Promise<z.infer<T>> {
    return schema.parse(json(await this.request(path, q)));
  }
  async last<T extends z.ZodTypeAny>(
    schema: T,
    cluster: string,
    topic: string,
  ): Promise<z.infer<T>> {
    return schema.parse(
      json(
        await this.request(
          [cluster, "topic", "last-record"],
          {},
          { topics: [topic] },
        ),
      ),
    );
  }
  async search<T extends z.ZodTypeAny>(
    schema: T,
    cluster: string,
    topic: string,
    q: Query,
    expression?: unknown,
  ): Promise<z.infer<T>[]> {
    const raw = await this.request(
      [cluster, "topic", topic, "data", "search"],
      q,
      expression,
      true,
    );
    const records: z.infer<T>[] = [];
    let ended = false;
    for (const frame of raw.split(/\r?\n\r?\n/)) {
      const lines = frame.split(/\r?\n/);
      const event = lines
        .find((l) => l.startsWith("event:"))
        ?.slice(6)
        .trim();
      const data = lines
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5))
        .join("\n");
      if (!data) continue;
      if (event !== "searchBody" && event !== "searchEnd")
        throw new ToolError("Unexpected AKHQ search event");
      const page = z
        .object({ records: z.array(schema).nullish() })
        .parse(json(data));
      records.push(...(page.records ?? []));
      if (event === "searchEnd") ended = true;
    }
    if (!ended)
      throw new ToolError(
        "Incomplete AKHQ search stream. Narrow the time range.",
      );
    return records;
  }
  async pages<T extends z.ZodTypeAny>(
    schema: T,
    path: Path,
    q: Query = {},
  ): Promise<z.infer<T>[]> {
    const rows: z.infer<T>[] = [];
    for (let page = 1; page <= 50; page++) {
      const p = await this.get(
        z.object({
          results: z.array(schema),
          total: z.number().int().nonnegative(),
        }),
        path,
        { ...q, page },
      );
      rows.push(...p.results);
      if (rows.length >= p.total) return rows;
      if (!p.results.length) break;
    }
    throw new ToolError("Incomplete result set. Narrow the search.");
  }
}
