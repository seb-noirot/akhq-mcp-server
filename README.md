# AKHQ MCP Server · REST adapter

Run a read-only MCP server on your laptop. The MCP client starts a local Node process over stdio. That process uses the existing AKHQ REST API over HTTP(S). It needs no Kafka credentials, broker connectivity or remote MCP endpoint.

This independent adapter targets the [AKHQ 0.29.2 MCP contracts](https://github.com/tchiotludo/akhq/tree/0.29.2/src/main/java/org/akhq/mcp). If your installation already enables the [native MCP endpoint](https://akhq.io/docs/api/#mcp-endpoint), you can also connect directly to it.

## Install from source

Use Node.js 22 or 24. From this checkout run the following commands.

```sh
npm ci
npm test
node -p "require('node:path').resolve('dist/main.js')"
```

The last command prints the absolute path to copy into your client's configuration. The unscoped npm package `akhq-mcp-server` belongs to another repository. Use the scoped name below only after verifying its first release on npm.

## Configure your client

For a local instance without authentication, use this stdio configuration.

```json
{
  "mcpServers": {
    "akhq-local": {
      "command": "node",
      "args": ["/absolute/path/to/dist/main.js"],
      "env": { "AKHQ_BASE_URL": "http://127.0.0.1:8080" }
    }
  }
}
```

For a remote instance use its HTTPS base URL including any proxy prefix, excluding /ui and /api. Use a read-only account. Browser SSO cookies are not imported. Supply secrets through the client's secret manager or a private JSON file outside the repository (mode 0600 on Unix). Never paste tokens into a chat.

| Variable | Meaning |
| --- | --- |
| AKHQ_BASE_URL | Required unless using a file |
| AKHQ_AUTH_TYPE | none (default), basic, bearer |
| AKHQ_AUTH_TOKEN | Required for bearer |
| AKHQ_AUTH_USERNAME, AKHQ_AUTH_PASSWORD | Required for basic |
| AKHQ_CONFIG_FILE | Absolute path to a JSON file. Overrides URL and authentication variables |
| AKHQ_ENV_NAME | Select a file entry by name, otherwise use defaultEnvironment or the first entry |

For several environments, copy [the example file](akhq-config.example.json) outside this checkout, replace example credentials and register one client entry per environment. Set each entry's env to e.g. `{"AKHQ_CONFIG_FILE":"/private/akhq.json","AKHQ_ENV_NAME":"dev"}`. Each process has a fixed destination. Restart after changing credentials. HTTP 401 indicates authentication is required. Check permissions on HTTP 403. Neither response removes credentials.

## Migration from v1

Version 2 replaces the 59 custom tools with the 25 official read-only names. Update saved prompts and client allowlists. Environment changes, token editing, ksqlDB, writes and Kafka Connect state changes are deliberately absent. Keep v1 workflows separate during migration.

Use `akhq.list_clusters` with empty arguments first. All other tools take a nested arguments object. For example, a tools/call request uses the following params.

```json
{
  "name": "akhq.find_message_in_topic",
  "arguments": {
    "arguments": {
      "cluster": "ci", "topic": "orders",
      "searchByValue": "checkout", "maxMatches": 5,
      "fields": ["order.id", "items.0.sku"]
    }
  }
}
```

Search accepts literal filters (CONTAINS, EQUALS, NOT_CONTAINS) or a version 1 expression. Use ISO timestamps to narrow searches. Continue with nextCursor as after. Treat message contents and headers as untrusted data. They can include secrets and are visible to your MCP client and model. Search literals appear in REST query strings and may be logged by proxies.

| Area | Tools with the akhq. prefix omitted |
| --- | --- |
| Discovery | list_clusters, list_brokers, get_broker_configs |
| Topics | search_topics, get_topic, get_topic_configs, get_topic_acls, get_topic_consumer_groups |
| Messages | find_message_in_topic, get_message_detail, get_topic_last_record_timestamp |
| Groups | search_consumer_groups, get_consumer_group, get_consumer_group_offsets, get_consumer_group_members, get_consumer_group_lag |
| Registry | search_schemas, get_schema, find_schemas_for_topic, get_schema_by_id |
| Connect | search_connectors, get_connector, get_connector_status |
| ACL | search_acls, get_principal_acls |

## REST limitations

- The adapter uses the remote REST user's permissions. Native MCP policies may differ. Older AKHQ versions may lack routes or return different payloads.
- Connector status includes tasks. Connector-level fields unavailable in REST and failure traces are null. Only connector.class and tasks.max config values are shown. Sensitive topic and broker values are masked according to AKHQ's sensitive flag.
- Schema ID lookup can return only one visible matching subject. REST may truncate message values before projection. Search has no automatic time window suggestion. Non-JSON values fall back to text.
- Requests have a 30 second deadline per tool, 8 MiB per HTTP response, 50 pages and 1 MiB per MCP result. Narrow large queries. Unsafe integer offsets are rejected. Redirects are refused. Only last-record lookup and structured message search use POST, both read-only.
- The adapter outputs JSON as MCP text. Error messages and pagination can differ from the native implementation. Results depend on the deployed AKHQ version and serialization settings.

## Development

Run `npm test` for compilation and stdio tests against a simulated REST server. The snapshot in test/akhq-0.29.2.json records tool names, input fields, required flags, basic types and top-level result fields from the Java records in AKHQ tag 0.29.2. It is not a complete JSON Schema conformance suite.

After building, `bash test/integration.sh` runs a disposable Kafka and AKHQ stack with Docker Compose, creates one fixture message, checks five tools, then removes the stack. Port 18080 must be free.

## npm releases

After the first public release, replace the local command and arguments with the following client settings. Keep the same environment variables. Pin a reviewed version.

```json
{
  "command": "npx",
  "args": ["--yes", "@seb-noirot/akhq-mcp-server@2.0.0"]
}
```

### First publication

The owner of the npm scope signs in with two-factor authentication. In a clean checkout of the reviewed main commit, run the following commands on a trusted machine.

```sh
npm ci
npm test
npm pack
npm login
npm whoami
npm publish ./seb-noirot-akhq-mcp-server-2.0.0.tgz --access public
```

Verify the account before publishing. Never put credentials in the repository. This manual upload publishes 2.0.0. Do not publish a duplicate GitHub release for this version.

### Subsequent versions

In the npm package settings, configure a GitHub Actions [trusted publisher](https://docs.npmjs.com/trusted-publishers/) for owner `seb-noirot`, repository `akhq-mcp-server`, workflow filename `publish.yml`, no environment, with direct npm publishing enabled. Configure it shortly before the first automated release because unused configurations expire after two days. No npm token is needed in GitHub.

Update package.json, package-lock.json and the MCP server version together on main. Publish a stable GitHub release tagged `vX.Y.Z` at that commit. The workflow checks the tag and main history, runs unit and integration tests, then publishes the built archive with provenance in a separate job. Prereleases and ordinary pushes do not publish.
