import { z } from "zod";
import {
  type Register,
  name,
  scope,
  topic,
  index,
  limit,
  search,
  subset,
  matches,
} from "./server.js";
const acl = z
  .object({
    resource: z.object({
      resourceType: z.string(),
      name: z.string(),
      patternType: z.string(),
    }),
    operation: z.object({ operation: z.string(), permissionType: z.string() }),
    host: z.string(),
  })
  .transform((x) => ({
    resourceType: x.resource.resourceType,
    resourceName: x.resource.name,
    patternType: x.resource.patternType,
    ...x.operation,
    host: x.host,
  }));
const access = z.object({ principal: z.string(), acls: z.array(acl) });
const task = z.object({
  id: index,
  state: z.string().nullish(),
  workerId: z.string().nullish(),
  trace: z.string().nullish(),
});
const connector = z.object({
  name: z.string(),
  type: z.string().nullish(),
  configs: z.record(z.string().nullable()).default({}),
  tasks: z.array(task).default([]),
});
const target = { ...scope, connect: name, name };
export function metadata(add: Register) {
  add(
    "search_acls",
    "Find principals and ACL counts.",
    search,
    async (api, a) => {
      const rows = await api.get(z.array(access), [a.cluster, "acls"], {
        search: a.search,
      });
      const all = rows.filter((x) => matches(x.principal, a.search));
      const { items, meta } = subset(all, a.maxResults);
      return {
        cluster: a.cluster,
        totalMatches: all.length,
        ...meta,
        principals: items.map((x) => ({
          principal: x.principal,
          aclCount: x.acls.length,
        })),
      };
    },
  );
  add(
    "get_principal_acls",
    "Inspect ACLs for an exact principal, e.g. User:alice.",
    { ...scope, principal: name, resourceType: name.optional(), ...limit },
    async (api, a) => {
      const row = await api.get(
        access,
        [a.cluster, "acls", Buffer.from(a.principal).toString("base64")],
        { resourceType: a.resourceType?.toUpperCase() },
      );
      const { items, meta } = subset(row.acls, a.maxResults ?? 100, 500);
      return {
        cluster: a.cluster,
        principal: a.principal,
        totalAcls: row.acls.length,
        ...meta,
        acls: items,
      };
    },
  );
  add(
    "get_topic_acls",
    "List principals and ACLs applying to this topic.",
    { ...topic, ...limit },
    async (api, a) => {
      const rows = await api.get(z.array(access), [
        a.cluster,
        "topic",
        a.topic,
        "acls",
      ]);
      const { items, meta } = subset(rows, a.maxResults);
      return {
        cluster: a.cluster,
        topic: a.topic,
        totalMatches: rows.length,
        ...meta,
        principals: items,
      };
    },
  );
  add(
    "search_connectors",
    "Find Kafka Connect connectors by name or task status.",
    { ...search, connect: name, status: name.optional() },
    async (api, a) => {
      const rows = await api.pages(
        connector,
        [a.cluster, "connect", a.connect],
        { search: a.search, status: a.status },
      );
      const all = rows
        .filter(
          (x) =>
            matches(x.name, a.search) &&
            (!a.status || x.tasks.some((t) => t.state === a.status)),
        )
        .sort((x, y) => x.name.localeCompare(y.name));
      const { items, meta } = subset(all, a.maxResults);
      return {
        cluster: a.cluster,
        connect: a.connect,
        totalMatches: all.length,
        ...meta,
        connectors: items.map((c) => {
          const taskStates: Record<string, number> = Object.create(null);
          for (const t of c.tasks) {
            const s = t.state ?? "UNKNOWN";
            taskStates[s] = (taskStates[s] ?? 0) + 1;
          }
          return {
            name: c.name,
            type: c.type ?? null,
            connectorClass: c.configs["connector.class"] ?? null,
            taskCount: c.tasks.length,
            taskStates,
          };
        }),
      };
    },
  );
  add(
    "get_connector",
    "Get connector metadata. Only class and task count settings are disclosed.",
    target,
    async (api, a) => {
      const c = await api.get(connector, [
        a.cluster,
        "connect",
        a.connect,
        a.name,
      ]);
      return {
        ...a,
        type: c.type ?? null,
        connectorClass: c.configs["connector.class"] ?? null,
        taskCount: c.tasks.length,
        configs: Object.fromEntries(
          Object.entries(c.configs).map(([k, v]) => [
            k,
            ["connector.class", "tasks.max"].includes(k) ? v : "[redacted]",
          ]),
        ),
      };
    },
  );
  add(
    "get_connector_status",
    "Read task status. AKHQ REST omits connector-level status. Null means unavailable. Traces are withheld.",
    target,
    async (api, a) => {
      const tasks = await api.get(z.array(task), [
        a.cluster,
        "connect",
        a.connect,
        a.name,
        "tasks",
      ]);
      return {
        ...a,
        state: null,
        workerId: null,
        trace: null,
        tasks: tasks.map((t) => ({
          id: t.id,
          state: t.state ?? null,
          workerId: t.workerId ?? null,
          trace: null,
        })),
      };
    },
  );
}
