import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { Api, ToolError } from "./api.js";
import type { Environment } from "./config.js";
export const name = z
  .string()
  .trim()
  .min(1)
  .max(1024)
  .refine((s) => s !== "." && s !== "..", "Invalid name");
export const index = z.number().int().safe().nonnegative();
export const scope = { cluster: name };
export const topic = { ...scope, topic: name };
export const limit = { maxResults: index.positive().optional() };
export const search = {
  ...scope,
  search: z.string().trim().max(1024).optional(),
  ...limit,
};
export function subset<T>(rows: T[], max = 50, cap = 200) {
  const items = rows.slice(0, Math.min(max, cap));
  return {
    items,
    meta: {
      truncated: items.length < rows.length,
      message: "Showing " + items.length + " of " + rows.length + ".",
    },
  };
}
export function matches(s: string, q = "") {
  return q
    .toLowerCase()
    .split(/\s+/)
    .every((t) => s.toLowerCase().includes(t));
}
export function registry(server: McpServer, env: Environment) {
  return function add<S extends z.ZodRawShape>(
    id: string,
    description: string,
    shape: S,
    run: (api: Api, a: z.infer<z.ZodObject<S>>) => Promise<unknown>,
  ) {
    const schema = z.object(shape).strict();
    const inputSchema: z.ZodRawShape =
      id === "list_clusters" ? {} : { arguments: schema };
    server.registerTool(
      "akhq." + id,
      {
        description,
        inputSchema,
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: true,
        },
      },
      async (input, extra) => {
        try {
          const result = await run(
            new Api(env, extra.signal),
            schema.parse(input.arguments ?? {}),
          );
          const text = JSON.stringify(result);
          if (Buffer.byteLength(text) > 1024 * 1024)
            throw new ToolError(
              "Result exceeds 1 MiB. Reduce maxResults, maxMatches or select fields.",
            );
          return { isError: false, content: [{ type: "text", text }] };
        } catch (err) {
          const text =
            err instanceof ToolError
              ? err.message
              : err instanceof z.ZodError
                ? "Unexpected AKHQ response shape. Check REST compatibility."
                : err instanceof Error &&
                    ["TimeoutError", "AbortError"].includes(err.name)
                  ? "Request cancelled or timed out."
                  : "Could not complete AKHQ request. Check connectivity and configuration.";
          return { isError: true, content: [{ type: "text", text }] };
        }
      },
    );
  };
}
export type Register = ReturnType<typeof registry>;
