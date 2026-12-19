import { z } from "zod";
import { ToolError } from "./api.js";
import { type Register, topic, index } from "./server.js";
const join = z.enum(["AND", "OR"]).nullish();
const condition = z
  .object({
    join,
    field: z.enum([
      "key",
      "value",
      "headerKey",
      "headerValue",
      "keySubject",
      "valueSubject",
    ]),
    operator: z.enum(["contains", "notContains", "equals", "matchesRegex"]),
    value: z.string().max(8192),
  })
  .strict();
const expression = z
  .object({
    version: z.literal(1),
    groups: z
      .array(
        z
          .object({ join, conditions: z.array(condition).min(1).max(100) })
          .strict(),
      )
      .min(1)
      .max(100),
  })
  .strict();
const literal = z.string().min(1).max(8192).optional();
const match = z.enum(["CONTAINS", "EQUALS", "NOT_CONTAINS"]).optional();
const instant = z.string().datetime({ offset: true }).optional();
const query = {
  ...topic,
  searchByKey: literal,
  searchByKeyMatchType: match,
  searchByValue: literal,
  searchByValueMatchType: match,
  searchByHeaderKey: literal,
  searchByHeaderKeyMatchType: match,
  searchByHeaderValue: literal,
  searchByHeaderValueMatchType: match,
  expression: expression.optional(),
  partition: index.optional(),
  timestamp: instant,
  endTimestamp: instant,
  maxMatches: index.positive().optional(),
  fields: z.array(z.string().min(1).max(300)).max(100).optional(),
  after: z
    .string()
    .max(24000)
    .regex(/^\d+-\d+(_\d+-\d+)*$/)
    .optional(),
};
const record = z.object({
  partition: index,
  offset: index,
  timestamp: z.string().nullish(),
  key: z.string().nullish(),
  value: z.string().nullish(),
  truncated: z.boolean().nullish(),
  headers: z
    .array(z.object({ key: z.string(), value: z.string().nullable() }))
    .default([]),
});
function project(text: string | null, fields: string[]) {
  if (!fields.length || text == null) return null;
  let root: unknown;
  try {
    root = JSON.parse(text);
  } catch {
    return null;
  }
  return Object.fromEntries(
    fields.map((path) => {
      let current = root;
      for (const part of path.split(".")) {
        if (
          !current ||
          typeof current !== "object" ||
          !Object.hasOwn(current, part)
        )
          return [path, null];
        current = (current as Record<string, unknown>)[part];
      }
      return [path, current];
    }),
  );
}
export function messages(add: Register) {
  add(
    "get_topic_last_record_timestamp",
    "Find the timestamp of the last record in this topic.",
    topic,
    async (api, a) => {
      const rows = await api.last(
        z.record(z.object({ timestamp: z.string().nullish() }).nullable()),
        a.cluster,
        a.topic,
      );
      const timestamp = rows[a.topic]?.timestamp ?? null;
      return {
        found: !!timestamp,
        topic: a.topic,
        timestamp,
        message: timestamp
          ? "Last record timestamp found."
          : "No timestamp found.",
      };
    },
  );
  add(
    "get_message_detail",
    "Read one exact partition and offset, including headers.",
    { ...topic, partition: index, offset: index },
    async (api, a) => {
      const data = await api.get(z.object({ results: z.array(record) }), [
        a.cluster,
        "topic",
        a.topic,
        "data",
        "record",
        a.partition,
        a.offset,
      ]);
      const r = data.results.find(
        (x) => x.partition === a.partition && x.offset === a.offset,
      );
      return {
        found: !!r,
        topic: a.topic,
        partition: a.partition,
        offset: a.offset,
        timestamp: r?.timestamp ?? null,
        key: r?.key ?? null,
        value: r?.value ?? null,
        headers: r?.headers ?? [],
        message: !r
          ? "No exact record found."
          : r.truncated
            ? "Value truncated by AKHQ REST."
            : "Message found.",
      };
    },
  );
  add(
    "find_message_in_topic",
    "Search oldest first. Provide a literal searchBy filter or a structured expression. Dates are ISO 8601. Project JSON with fields (dot paths). Pass nextCursor as after. Defaults to one match.",
    query,
    async (api, a) => {
      const keys = [
        "searchByKey",
        "searchByValue",
        "searchByHeaderKey",
        "searchByHeaderValue",
      ] as const;
      if (!!a.expression === keys.some((k) => !!a[k]))
        throw new ToolError(
          "Provide either an expression or at least one searchBy filter.",
        );
      if (
        a.timestamp &&
        a.endTimestamp &&
        Date.parse(a.timestamp) > Date.parse(a.endTimestamp)
      )
        throw new ToolError("End precedes start.");
      const fields = a.fields ?? [];
      const size = Math.min(a.maxMatches ?? 1, fields.length ? 500 : 25);
      const q: Record<string, string | number | undefined> = {
        partition: a.partition,
        timestamp: a.timestamp,
        endTimestamp: a.endTimestamp,
        after: a.after,
        sort: "OLDEST",
        size: size + 1,
      };
      for (const k of keys)
        if (a[k])
          q[k] =
            a[k] +
            "_" +
            { CONTAINS: "C", EQUALS: "E", NOT_CONTAINS: "N" }[
              a[(k + "MatchType") as `${typeof k}MatchType`] ?? "CONTAINS"
            ];
      const rows = await api.search(
        record,
        a.cluster,
        a.topic,
        q,
        a.expression,
      );
      // Preserve prior partition positions. The extra record is lookahead, not part of the cursor.
      const cursor = new Map<number, number>();
      for (const item of a.after?.split("_") ?? []) {
        const [p, o] = item.split("-").map(Number);
        if (!Number.isSafeInteger(o) || !Number.isSafeInteger(p))
          throw new ToolError("Invalid cursor");
        cursor.set(p, o);
      }
      const messages = [];
      let budget = 800000;
      for (const r of rows.slice(0, size)) {
        const selected = project(r.value ?? null, fields);
        const value = selected ? null : (r.value ?? null);
        const entry = {
          partition: r.partition,
          offset: r.offset,
          timestamp: r.timestamp ?? null,
          key: r.key ?? null,
          value: value?.slice(0, 100000) ?? null,
          valueTruncated: r.truncated || (value?.length ?? 0) > 100000 || null,
          fields: selected,
        };
        budget -= Buffer.byteLength(JSON.stringify(entry));
        if (budget < 0) {
          if (!messages.length)
            throw new ToolError(
              "Projected message too large. Select fewer fields.",
            );
          break;
        }
        messages.push(entry);
        cursor.set(
          r.partition,
          Math.max(cursor.get(r.partition) ?? -1, r.offset),
        );
      }
      const hasMore = rows.length > messages.length;
      return {
        found: !!messages.length,
        topic: a.topic,
        matchCount: messages.length,
        hasMore,
        nextCursor: hasMore
          ? [...cursor].map(([p, o]) => p + "-" + o).join("_")
          : null,
        messages,
        message:
          messages.length +
          " match(es)." +
          (hasMore ? " Continue with nextCursor." : "") +
          (messages.some((x) => x.valueTruncated)
            ? " Some values were truncated."
            : ""),
        timeWindowSuggestion: null,
      };
    },
  );
}
