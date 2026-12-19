import { z } from "zod";
import { Api, ToolError } from "./api.js";
import {
  type Register,
  scope,
  topic,
  name,
  index,
  search,
  subset,
  matches,
} from "./server.js";
const subjectRow = z.object({ subject: z.string() });
const schema = subjectRow.extend({
  id: index.nullish(),
  version: index,
  schema: z.string().nullish(),
  schemaType: z.string().nullish(),
  compatibilityLevel: z.string().nullish(),
  references: z
    .array(
      z.object({ name: z.string(), subject: z.string(), version: z.number() }),
    )
    .nullish(),
  exception: z.string().nullish(),
});
async function get(
  api: Api,
  cluster: string,
  subject: string,
  version?: number,
) {
  // SchemaController decodes the path variable a second time.
  const rows = await api.get(z.array(schema), [
    cluster,
    "schema",
    subject.replaceAll("%", "%25").replaceAll("+", "%2B"),
    "version",
  ]);
  const sorted = rows
    .filter((x) => x.subject === subject)
    .sort((a, b) => a.version - b.version);
  const s =
    version === undefined
      ? sorted.at(-1)
      : sorted.find((x) => x.version === version);
  if (!s) throw new ToolError("No matching schema version.");
  return {
    cluster,
    subject,
    id: s.id ?? null,
    version: s.version,
    versions: sorted.map((x) => x.version),
    schemaType: s.schemaType ?? null,
    compatibilityLevel: s.compatibilityLevel ?? null,
    schema: s.schema?.slice(0, 100000) ?? null,
    schemaTruncated: (s.schema?.length ?? 0) > 100000,
    references: s.references ?? [],
    error: s.exception ? "AKHQ reported a schema error." : null,
  };
}
async function subjects(api: Api, cluster: string, search?: string) {
  const rows = await api.pages(subjectRow, [cluster, "schema"], { search });
  return rows
    .map((x) => x.subject)
    .filter((x) => matches(x, search))
    .sort();
}
export function schemas(add: Register) {
  add(
    "search_schemas",
    "Search visible Schema Registry subjects.",
    search,
    async (api, a) => {
      const all = await subjects(api, a.cluster, a.search);
      const { items, meta } = subset(all, a.maxResults);
      return {
        cluster: a.cluster,
        totalMatches: all.length,
        ...meta,
        subjects: items,
      };
    },
  );
  add(
    "get_schema",
    "Fetch a specific schema version or the latest version.",
    { ...scope, subject: name, version: index.positive().optional() },
    (api, a) => get(api, a.cluster, a.subject, a.version),
  );
  add(
    "find_schemas_for_topic",
    "Find key and value schemas and other matching subjects.",
    topic,
    async (api, { cluster, topic }) => {
      const names = await subjects(api, cluster, topic);
      const key = topic + "-key",
        value = topic + "-value";
      return {
        cluster,
        topic,
        keySchema: names.includes(key) ? await get(api, cluster, key) : null,
        valueSchema: names.includes(value)
          ? await get(api, cluster, value)
          : null,
        otherSubjects: names
          .filter((n) => n !== key && n !== value)
          .slice(0, 50),
        message: "Visible subjects matching the topic.",
      };
    },
  );
  add(
    "get_schema_by_id",
    "Resolve a global ID. REST returns at most one subject, optionally preferring a topic.",
    { ...scope, id: index, topic: name.optional() },
    async (api, { cluster, id, topic }) => {
      const row = await api.get(
        subjectRow.extend({ version: index.nullish() }).nullable(),
        [cluster, "schema", "id", id],
        { topic },
      );
      if (
        !row ||
        !(await subjects(api, cluster, row.subject)).includes(row.subject)
      )
        return {
          cluster,
          id,
          subjects: [],
          schema: null,
          message: "No visible match returned by REST.",
        };
      const resolved = await get(
        api,
        cluster,
        row.subject,
        row.version ?? undefined,
      );
      if (resolved.id !== id)
        throw new ToolError("Unable to verify schema ID.");
      return {
        cluster,
        id,
        subjects: [{ subject: row.subject, version: resolved.version }],
        schema: resolved,
        message:
          "REST returns only one matching subject. Other matches may exist.",
      };
    },
  );
}
