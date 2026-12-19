// Only run against the disposable fixture in compose.yml.
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const client = new Client({ name: "smoke", version: "1" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: ["dist/main.js"],
    env: { AKHQ_BASE_URL: "http://127.0.0.1:18080" },
  }),
);
async function call(name, args) {
  const result = await client.callTool({
    name: "akhq." + name,
    arguments: args ? { arguments: args } : {},
  });
  assert.equal(result.isError, false, name + " " + result.content[0].text);
  return JSON.parse(result.content[0].text);
}
try {
  const target = { cluster: "ci", topic: "orders" };
  assert.equal((await call("list_clusters")).clusters[0].name, "ci");
  assert.equal((await call("get_topic", target)).partitionCount, 1);
  assert.equal(
    (await call("search_topics", { cluster: "ci", search: "orders" })).topics[0]
      .name,
    "orders",
  );
  assert.equal(
    (await call("get_message_detail", { ...target, partition: 0, offset: 0 }))
      .value,
    "hello-akhq",
  );
  assert.equal(
    (
      await call("find_message_in_topic", {
        ...target,
        searchByValue: "hello-akhq",
      })
    ).found,
    true,
  );
} finally {
  await client.close();
}
