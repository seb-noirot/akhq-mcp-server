import { z } from "zod";
import {
  type Register,
  scope,
  topic,
  index,
  limit,
  search,
  subset,
  matches,
} from "./server.js";
const config = z.object({
  name: z.string(),
  value: z.string().nullish(),
  source: z.string().nullish(),
  sensitive: z.boolean(),
  readOnly: z.boolean(),
});
const partition = z.object({
  id: index,
  firstOffset: index,
  lastOffset: index,
  logDirSize: index,
  nodes: z.array(
    z.object({ id: index, leader: z.boolean(), inSyncReplicas: z.boolean() }),
  ),
});
const broker = z.object({
  id: index,
  host: z.string(),
  port: index,
  rack: z.string().nullish(),
});
export function topics(add: Register) {
  add(
    "list_clusters",
    "List available Kafka clusters and configured services. No arguments.",
    {},
    async (api) => {
      const data = await api.get(
        z.array(
          z.object({
            id: z.string(),
            registry: z.boolean(),
            registryType: z.string().nullish(),
            connects: z.array(z.string()).default([]),
            ksqldbs: z.array(z.string()).default([]),
          }),
        ),
        ["cluster"],
      );
      return {
        clusters: data.map((x) => ({
          name: x.id,
          schemaRegistry: x.registry,
          schemaRegistryType: x.registryType ?? null,
          connects: x.connects,
          ksqldbs: x.ksqldbs,
        })),
        message: data.length + " cluster(s).",
      };
    },
  );
  add(
    "list_brokers",
    "List brokers and the controller.",
    scope,
    async (api, { cluster }) => {
      const data = await api.get(
        z.object({
          id: z.string().nullish(),
          controller: z.object({ id: z.number() }).nullish(),
          nodes: z.array(broker),
        }),
        [cluster, "node"],
      );
      const controllerId = data.controller?.id ?? null;
      return {
        cluster,
        clusterId: data.id ?? null,
        controllerId,
        brokers: data.nodes
          .sort((a, b) => a.id - b.id)
          .map((n) => ({
            ...n,
            rack: n.rack ?? null,
            controller: n.id === controllerId,
          })),
        message: data.nodes.length + " broker(s).",
      };
    },
  );
  add(
    "search_topics",
    "Search all topics by space-separated terms, including internal topics.",
    search,
    async (api, { cluster, search, maxResults }) => {
      const rows = await api.pages(
        z.object({ name: z.string(), partitions: z.array(z.unknown()) }),
        [cluster, "topic"],
        { show: "ALL", search, uiPageSize: 50 },
      );
      const all = rows
        .filter((t) => matches(t.name, search))
        .sort((a, b) => a.name.localeCompare(b.name));
      const { items, meta } = subset(all, maxResults);
      return {
        cluster,
        totalMatches: all.length,
        ...meta,
        topics: items.map((x) => ({
          name: x.name,
          partitions: x.partitions.length,
        })),
      };
    },
  );
  add(
    "get_topic",
    "Inspect partition offsets, replicas, size and under-replication.",
    { ...topic, ...limit },
    async (api, { cluster, topic, maxResults }) => {
      const t = await api.get(
        z.object({
          name: z.string(),
          internalTopic: z.boolean().optional(),
          internal: z.boolean(),
          logDirSize: index.nullish(),
          partitions: z.array(partition),
        }),
        [cluster, "topic", topic],
      );
      const all = t.partitions.sort((a, b) => a.id - b.id);
      const { items, meta } = subset(all, maxResults ?? 100, 500);
      return {
        cluster,
        name: t.name,
        internal: t.internalTopic ?? t.internal,
        partitionCount: all.length,
        replicationFactor: all.reduce((r, p) => Math.max(r, p.nodes.length), 0),
        underReplicatedPartitions: all.filter((p) =>
          p.nodes.some((n) => !n.inSyncReplicas),
        ).length,
        totalRecords: all.reduce((r, p) => r + p.lastOffset - p.firstOffset, 0),
        sizeBytes: t.logDirSize ?? null,
        ...meta,
        partitions: items.map((p) => ({
          id: p.id,
          leader: p.nodes.find((n) => n.leader)?.id ?? -1,
          firstOffset: p.firstOffset,
          lastOffset: p.lastOffset,
          records: p.lastOffset - p.firstOffset,
          sizeBytes: p.logDirSize,
          replicas: p.nodes
            .sort((a, b) => a.id - b.id)
            .map((n) => ({
              brokerId: n.id,
              leader: n.leader,
              inSync: n.inSyncReplicas,
            })),
        })),
      };
    },
  );
  const options = { ...search, onlyOverridden: z.boolean().optional() };
  for (const kind of ["topic", "broker"] as const) {
    const shape =
      kind === "topic"
        ? { ...options, topic: topic.topic }
        : { ...options, brokerId: index };
    add(
      "get_" + kind + "_configs",
      "Read " + kind + " configuration, with sensitive values masked.",
      shape,
      async (api, a) => {
        const resource =
          "topic" in a
            ? String(a.topic)
            : "brokerId" in a
              ? String(a.brokerId)
              : "";
        const rows = await api.get(z.array(config), [
          a.cluster,
          kind === "topic" ? "topic" : "node",
          resource,
          "configs",
        ]);
        const all = rows.filter(
          (x) =>
            matches(x.name, a.search) &&
            (!a.onlyOverridden ||
              (x.source &&
                !["STATIC_BROKER_CONFIG", "DEFAULT_CONFIG"].includes(
                  x.source,
                ))),
        );
        const { items, meta } = subset(all, a.maxResults ?? 100, 500);
        return {
          cluster: a.cluster,
          resourceType: kind.toUpperCase(),
          resource,
          totalConfigs: all.length,
          ...meta,
          configs: items.map((x) => ({
            ...x,
            source: x.source ?? null,
            value: x.sensitive ? null : (x.value ?? null),
          })),
        };
      },
    );
  }
}
