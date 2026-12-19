#!/usr/bin/env bash
set -euo pipefail
compose() {
  docker compose -p "akhq-smoke-$$" -f test/compose.yml "$@"
}
trap 'compose down --volumes' EXIT
compose up -d
compose exec -T kafka /opt/kafka/bin/kafka-topics.sh --bootstrap-server kafka:9092 --create --topic orders --partitions 1 --replication-factor 1
echo 'hello-akhq' | compose exec -T kafka /opt/kafka/bin/kafka-console-producer.sh --bootstrap-server kafka:9092 --topic orders
curl --retry 30 --retry-delay 2 --retry-all-errors -fsS http://127.0.0.1:18080/api/cluster >/dev/null
node test/integration.js
