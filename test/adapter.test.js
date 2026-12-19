import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { loadConfig } from "../dist/config.js";
const contracts = JSON.parse(
  readFileSync(new URL("akhq-0.29.2.json", import.meta.url)),
);
const time = "2026-01-01T00:00:00Z";
const rec = {
  partition: 0,
  offset: 3,
  value: '{"order":{"id":42}}',
  timestamp: time,
};
const config = [
  { name: "password", value: "SECRET", sensitive: true, readOnly: true },
];
const topic = {
  name: "orders",
  internal: false,
  partitions: [
    {
      id: 0,
      firstOffset: 2,
      lastOffset: 33,
      logDirSize: 1024,
      nodes: [{ id: 1, leader: true, inSyncReplicas: false }],
    },
  ],
};
const group = {
  id: "g",
  state: "STABLE",
  simpleConsumerGroup: false,
  members: [
    {
      id: "id",
      clientId: "client",
      host: "local",
      assignments: [{ topic: "orders", partition: 0 }],
    },
  ],
  offsets: [
    { topic: "orders", partition: 0, offset: 7, lastOffset: 33 },
    { topic: "orders", partition: 1, offset: 0, lastOffset: 2 },
  ],
};
const connector = {
  name: "sink",
  type: "sink",
  configs: { password: "SECRET", "connector.class": "Sink" },
  tasks: [{ id: 0, state: "FAILED", trace: "SECRET" }],
};
const acl = {
  principal: "User:a",
  acls: [
    {
      host: "*",
      resource: {
        resourceType: "TOPIC",
        name: "orders",
        patternType: "LITERAL",
      },
      operation: { operation: "READ", permissionType: "ALLOW" },
    },
  ],
};
const schema = {
  subject: "orders-value",
  version: 1,
  id: 42,
  schema: "string",
};
const page = (x) => ({ results: [x], total: 1 });
const fixtures = {
  cluster: [{ id: "c", registry: true, connects: ["k"] }],
  "c/node": {
    id: "kafka",
    nodes: [{ id: 1, host: "broker", port: 9092 }],
    controller: { id: 1 },
  },
  "c/node/1/configs": config,
  "c/topic": page(topic),
  "c/topic/orders": topic,
  "c/topic/orders/configs": config,
  "c/topic/orders/groups": [group],
  "c/topic/orders/acls": [acl],
  "c/topic/orders/data/record/0/3": page(rec),
  "c/topic/last-record": { orders: rec },
  "c/group": page(group),
  "c/group/g": group,
  "c/group/g/members": group.members,
  "c/group/g/offsets": group.offsets,
  "c/acls": [acl],
  "c/acls/VXNlcjph": acl,
  "c/connect/k": page(connector),
  "c/connect/k/sink": connector,
  "c/connect/k/sink/tasks": connector.tasks,
  "c/schema": page(schema),
  "c/schema/orders-value/version": [schema],
  "c/schema/id/42": schema,
};
const calls = [];
let status = 200;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname.slice("/prefix/api/".length);
  let body = "";
  for await (const chunk of req) body += chunk;
  calls.push({
    url,
    path,
    body,
    method: req.method,
    auth: req.headers.authorization,
  });
  if (status !== 200) {
    res.writeHead(status, {
      "Content-Type": "application/json",
      Location: "/other",
    });
    return res.end("SECRET");
  }
  if (path === "c/topic/orders/data/search") {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(
      "event: searchBody\r\ndata: " +
        JSON.stringify({ records: [rec, { ...rec, offset: 4 }] }) +
        "\r\n\r\n",
    );
    return res.end("event:searchEnd\ndata:{}\n\n");
  }
  const data = fixtures[path];
  res.writeHead(data ? 200 : 404, { "Content-Type": "application/json" });
  res.end(JSON.stringify(data ?? {}));
});
const client = new Client({ name: "test", version: "1" });
before(async () => {
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: ["dist/main.js"],
      env: {
        AKHQ_BASE_URL: "http://127.0.0.1:" + server.address().port + "/prefix/",
        AKHQ_AUTH_TYPE: "bearer",
        AKHQ_AUTH_TOKEN: "test-only",
      },
    }),
  );
});
after(async () => {
  await client.close();
  server.close();
});
const input = {
  cluster: "c",
  topic: "orders",
  partition: 0,
  offset: 3,
  group: "g",
  connect: "k",
  name: "sink",
  principal: "User:a",
  id: 42,
  brokerId: 1,
  subject: "orders-value",
};
const call = (id, args) =>
  client.callTool({
    name: "akhq." + id,
    arguments: args ? { arguments: args } : {},
  });
test("MCP reports the version from the installed package", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  assert.equal(client.getServerVersion().version, pkg.version);
});

test("discover the official 0.29.2 read-only surface over stdio", async () => {
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name).sort(),
    Object.keys(contracts)
      .map((n) => "akhq." + n)
      .sort(),
  );
  for (const t of tools) {
    assert.equal(t.annotations.readOnlyHint, true);
    assert.equal(t.annotations.destructiveHint, false);
    const schema = t.inputSchema.properties.arguments;
    const expected = contracts[t.name.slice(5)].inputs;
    if (!Object.keys(expected).length) {
      assert.deepEqual(t.inputSchema.properties, {});
      continue;
    }
    assert.deepEqual(t.inputSchema.required, ["arguments"]);
    const actual = Object.fromEntries(
      Object.entries(schema.properties).map(([key, val]) => [
        key,
        [
          (val.$ref
            ? val.$ref
                .split("/")
                .slice(1)
                .reduce((o, k) => o[k], t.inputSchema)
            : val
          ).type,
          schema.required.includes(key),
        ],
      ]),
    );
    assert.deepEqual(actual, expected, t.name);
  }
});
for (const [id, { inputs, outputs }] of Object.entries(contracts)) {
  test(id, async () => {
    const args = Object.fromEntries(
      Object.entries(inputs)
        .filter(([, v]) => v[1])
        .map(([k]) => [k, input[k]]),
    );
    if (id === "find_message_in_topic")
      Object.assign(args, {
        searchByKey: "key",
        searchByKeyMatchType: "EQUALS",
        fields: ["order.id"],
      });
    const r = await call(id, id === "list_clusters" ? undefined : args);
    assert.equal(r.isError, false, r.content[0].text);
    assert.ok(!r.content[0].text.includes("SECRET"));
    const result = JSON.parse(r.content[0].text);
    assert.deepEqual(Object.keys(result).sort(), outputs.sort());
    const last = calls.at(-1);
    assert.equal(last.auth, "Bearer test-only");
    if (id === "get_consumer_group_lag") assert.equal(result.totalLag, 28);
    if (id === "get_topic") assert.equal(result.underReplicatedPartitions, 1);
    if (id === "get_schema_by_id") assert.equal(result.schema.id, 42);
    if (id === "get_topic_last_record_timestamp") {
      assert.equal(last.method, "POST");
      assert.deepEqual(JSON.parse(last.body), { topics: ["orders"] });
    }
    if (id === "find_message_in_topic") {
      assert.equal(last.url.searchParams.get("searchByKey"), "key_E");
      assert.equal(result.messages[0].fields["order.id"], 42);
      assert.equal(result.nextCursor, "0-3");
    }
  });
}
test("structured expressions use only the read-only search POST", async () => {
  const expression = {
    version: 1,
    groups: [
      { conditions: [{ field: "value", operator: "contains", value: "hi" }] },
    ],
  };
  const r = await call("find_message_in_topic", {
    cluster: "c",
    topic: "orders",
    expression,
  });
  assert.equal(r.isError, false);
  assert.deepEqual(JSON.parse(calls.at(-1).body), expression);
  for (const c of calls)
    assert.ok(
      c.method === "GET" ||
        (c.method === "POST" &&
          ["c/topic/last-record", "c/topic/orders/data/search"].includes(
            c.path,
          )),
    );
});
test("authorization errors do not discard the token, leak details or follow redirects", async () => {
  const count = calls.length;
  try {
    for (status of [403, 401, 302, 500]) {
      const r = await call("list_clusters");
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, new RegExp("HTTP " + status));
      assert.ok(!r.content[0].text.includes("SECRET"));
    }
  } finally {
    status = 200;
  }
  await call("list_clusters");
  assert.equal(calls.length, count + 5);
  assert.equal(calls.at(-1).auth, "Bearer test-only");
});
test("invalid filters, unknown fields and fractional offsets never reach REST", async () => {
  const count = calls.length;
  for (const a of [
    { partition: -1.5, searchByKey: "k" },
    {},
    { searchByKey: "k", url: "x" },
    { searchByKey: "k", topic: ".." },
  ]) {
    const r = await call("find_message_in_topic", {
      cluster: "c",
      topic: "orders",
      ...a,
    });
    assert.equal(r.isError, true);
  }
  assert.equal(calls.length, count);
});
test("pagination uses local page numbers", async () => {
  const original = fixtures["c/topic"];
  try {
    fixtures["c/topic"] = {
      ...original,
      total: 2,
      after: "https://invalid.example",
    };
    const r = await call("search_topics", { cluster: "c", maxResults: 1 });
    assert.equal(JSON.parse(r.content[0].text).truncated, true);
    assert.equal(calls.at(-1).url.searchParams.get("page"), "2");
  } finally {
    fixtures["c/topic"] = original;
  }
});
test("configuration validates credentials and explicit environment", () => {
  const e = { AKHQ_BASE_URL: "https://akhq.example" };
  for (const type of ["bearer", "basic", "typo"])
    assert.throws(() => loadConfig({ ...e, AKHQ_AUTH_TYPE: type }));
  assert.throws(() =>
    loadConfig({
      AKHQ_BASE_URL: "http://example.org",
      AKHQ_AUTH_TYPE: "bearer",
      AKHQ_AUTH_TOKEN: "secret",
    }),
  );
  assert.equal(
    loadConfig({
      AKHQ_CONFIG_FILE: "akhq-config.example.json",
      AKHQ_ENV_NAME: "dev",
    }).name,
    "dev",
  );
  assert.throws(() =>
    loadConfig({
      AKHQ_CONFIG_FILE: "akhq-config.example.json",
      AKHQ_ENV_NAME: "missing",
    }),
  );
});
