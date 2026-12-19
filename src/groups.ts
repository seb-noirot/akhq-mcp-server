import { z } from "zod";
import {
  type Register,
  limit,
  index,
  name,
  topic,
  scope,
  search,
  matches,
  subset,
} from "./server.js";
const pair = z.object({ topic: z.string(), partition: index });
const offset = pair
  .extend({
    offset: index.nullish(),
    firstOffset: index.nullish(),
    lastOffset: index.nullish(),
  })
  .transform((x) => ({
    ...x,
    offset: x.offset ?? null,
    firstOffset: x.firstOffset ?? null,
    lastOffset: x.lastOffset ?? null,
    lag:
      x.offset == null || x.lastOffset == null ? null : x.lastOffset - x.offset,
  }));
const member = z.object({
  id: z.string(),
  clientId: z.string(),
  host: z.string(),
  assignments: z.array(pair).default([]),
});
const group = z.object({
  id: z.string(),
  state: z.string(),
  simpleConsumerGroup: z.boolean(),
  partitionAssignor: z.string().nullish(),
  coordinator: z
    .object({
      id: z.number(),
      host: z.string(),
      port: z.number(),
      rack: z.string().nullish(),
    })
    .nullish(),
  members: z.array(member),
  offsets: z.array(offset),
});
const target = { ...scope, group: name };
const select = { ...target, ...limit, topic: name.optional() };
function summarize(g: z.infer<typeof group>) {
  const active = new Set(
    g.members.flatMap((m) => m.assignments.map((x) => x.topic)),
  );
  const lag = new Map<string, number>();
  for (const o of g.offsets)
    lag.set(o.topic, (lag.get(o.topic) ?? 0) + (o.lag ?? 0));
  const topics = [...new Set([...active, ...lag.keys()])]
    .sort()
    .map((topic) => ({
      topic,
      active: active.has(topic),
      lag: lag.get(topic) ?? 0,
    }));
  return {
    id: g.id,
    state: g.state,
    partitionAssignor: g.partitionAssignor ?? null,
    memberCount: g.members.length,
    topics,
    totalLag: topics.reduce((n, t) => n + t.lag, 0),
  };
}
export function groups(add: Register) {
  add(
    "search_consumer_groups",
    "Find consumer groups, member counts and total lag.",
    search,
    async (api, a) => {
      const rows = await api.pages(group, [a.cluster, "group"], {
        search: a.search,
      });
      const all = rows
        .filter((g) => matches(g.id, a.search))
        .sort((x, y) => x.id.localeCompare(y.id));
      const { items, meta } = subset(all, a.maxResults);
      return {
        cluster: a.cluster,
        totalMatches: all.length,
        ...meta,
        groups: items
          .map(summarize)
          .map((g) => ({ ...g, topics: g.topics.map((t) => t.topic) })),
      };
    },
  );
  add(
    "get_consumer_group",
    "Inspect a consumer group and lag by topic.",
    target,
    async (api, a) => {
      const g = await api.get(group, [a.cluster, "group", a.group]);
      return {
        cluster: a.cluster,
        ...summarize(g),
        simpleConsumerGroup: g.simpleConsumerGroup,
        coordinator: g.coordinator ?? null,
      };
    },
  );
  add(
    "get_consumer_group_offsets",
    "List committed and available offsets by partition.",
    select,
    async (api, a) => {
      const rows = await api.get(z.array(offset), [
        a.cluster,
        "group",
        a.group,
        "offsets",
      ]);
      const all = rows
        .filter((x) => !a.topic || x.topic === a.topic)
        .sort(
          (x, y) => x.topic.localeCompare(y.topic) || x.partition - y.partition,
        );
      const { items, meta } = subset(all, a.maxResults ?? 100, 500);
      return {
        cluster: a.cluster,
        group: a.group,
        totalOffsets: all.length,
        ...meta,
        offsets: items,
      };
    },
  );
  add(
    "get_consumer_group_members",
    "List group members and partition assignments.",
    { ...target, ...limit },
    async (api, a) => {
      const rows = await api.get(z.array(member), [
        a.cluster,
        "group",
        a.group,
        "members",
      ]);
      const { items, meta } = subset(rows, a.maxResults);
      return {
        cluster: a.cluster,
        group: a.group,
        totalMembers: rows.length,
        ...meta,
        members: items.map((m) => {
          const byTopic = new Map<string, number[]>();
          for (const x of m.assignments) {
            if (!byTopic.has(x.topic)) byTopic.set(x.topic, []);
            byTopic.get(x.topic)!.push(x.partition);
          }
          return {
            ...m,
            assignments: Array.from(byTopic, ([topic, partitions]) => ({
              topic,
              partitions: partitions.sort((x, y) => x - y),
            })),
          };
        }),
      };
    },
  );
  add(
    "get_consumer_group_lag",
    "Rank lagging partitions. Totals include partitions outside the returned page.",
    select,
    async (api, a) => {
      const g = await api.get(group, [a.cluster, "group", a.group]);
      const rows = g.offsets.filter((o) => !a.topic || o.topic === a.topic);
      const totals = new Map<
        string,
        { topic: string; lag: number; laggingPartitions: number }
      >();
      for (const o of rows) {
        const t = totals.get(o.topic) ?? {
          topic: o.topic,
          lag: 0,
          laggingPartitions: 0,
        };
        t.lag += o.lag ?? 0;
        if ((o.lag ?? 0) > 0) t.laggingPartitions++;
        totals.set(o.topic, t);
      }
      const rank = (x: { lag: number; topic: string }, y: typeof x) =>
        y.lag - x.lag || x.topic.localeCompare(y.topic);
      const topics = [...totals.values()].sort(rank);
      const all = rows
        .filter((o) => (o.lag ?? 0) > 0)
        .map((o) => ({
          topic: o.topic,
          partition: o.partition,
          offset: o.offset,
          endOffset: o.lastOffset,
          lag: o.lag!,
        }))
        .sort((x, y) => rank(x, y) || x.partition - y.partition);
      const { items, meta } = subset(all, a.maxResults ?? 20);
      return {
        cluster: a.cluster,
        group: a.group,
        state: g.state,
        totalLag: topics.reduce((n, t) => n + t.lag, 0),
        topics,
        totalLaggingPartitions: all.length,
        ...meta,
        partitions: items,
      };
    },
  );
  add(
    "get_topic_consumer_groups",
    "List groups consuming this topic and topic-specific lag.",
    { ...topic, ...limit, onlyActive: z.boolean().optional() },
    async (api, a) => {
      const rows = await api.get(
        z.array(group),
        [a.cluster, "topic", a.topic, "groups"],
        { groupsListView: a.onlyActive ? "HIDE_EMPTY" : undefined },
      );
      const all = rows
        .map(summarize)
        .map((g) => {
          const t = g.topics.find((x) => x.topic === a.topic);
          return {
            group: g.id,
            state: g.state,
            memberCount: g.memberCount,
            activeOnTopic: t?.active ?? false,
            lagOnTopic: t?.lag ?? 0,
          };
        })
        .filter((g) => !a.onlyActive || g.activeOnTopic);
      const { items, meta } = subset(all, a.maxResults);
      return {
        cluster: a.cluster,
        topic: a.topic,
        totalMatches: all.length,
        ...meta,
        groups: items,
      };
    },
  );
}
