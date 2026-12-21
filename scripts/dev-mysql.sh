#!/usr/bin/env bash
# Spins up a disposable MySQL 8.4 for OpenDBGrid integration tests.
#   scripts/dev-mysql.sh up      # start + wait until ready
#   scripts/dev-mysql.sh down    # stop + remove
#   scripts/dev-mysql.sh status  # report readiness
#
# The integration tests connect to:
#   mysql://odg:odg@127.0.0.1:33069/odg_test
# Override with ODG_TEST_MYSQL_URL when running the suite manually.

set -euo pipefail

CONTAINER=odg-mysql-test
PORT=33069
DB_USER=odg
DB_NAME=odg_test
URL="mysql://${DB_USER}:${DB_USER}@127.0.0.1:${PORT}/${DB_NAME}"

wait_ready() {
  echo "Waiting for MySQL to accept connections…"
  # the entrypoint starts a temporary server first: wait for real queries to keep working
  local ok=0
  for _ in $(seq 1 240); do
    if docker exec "$CONTAINER" mysql -h127.0.0.1 -u"$DB_USER" -p"$DB_USER" -e "SELECT 1" "$DB_NAME" >/dev/null 2>&1; then
      ok=$((ok + 1))
      [ "$ok" -ge 3 ] && { echo "MySQL is ready: $URL"; return 0; }
    else
      ok=0
    fi
    sleep 0.5
  done
  echo "Timed out waiting for $CONTAINER" >&2
  exit 1
}

case "${1:-up}" in
  up)
    if docker ps --format '{{.Names}}' | grep -q "^${CONTAINER}$"; then
      echo "$CONTAINER already running"
    elif docker ps -a --format '{{.Names}}' | grep -q "^${CONTAINER}$"; then
      docker start "$CONTAINER" >/dev/null
    else
      docker run -d --name "$CONTAINER" \
        -e MYSQL_ROOT_PASSWORD=odg \
        -e MYSQL_USER="$DB_USER" \
        -e MYSQL_PASSWORD="$DB_USER" \
        -e MYSQL_DATABASE="$DB_NAME" \
        -p "127.0.0.1:${PORT}:3306" \
        mysql:8.4 >/dev/null
    fi
    wait_ready
    # the tests create and use databases of their own, and kill their own queries
    docker exec "$CONTAINER" mysql -uroot -podg -e \
      "GRANT ALL PRIVILEGES ON *.* TO '${DB_USER}'@'%' WITH GRANT OPTION; FLUSH PRIVILEGES;" >/dev/null 2>&1
    echo "Run integration tests with: npm run test:integration"
    ;;
  down)
    docker rm -f "$CONTAINER" >/dev/null 2>&1 && echo "$CONTAINER removed" || echo "$CONTAINER was not running"
    ;;
  status)
    if docker ps --format '{{.Names}}' | grep -q "^${CONTAINER}$" \
       && docker exec "$CONTAINER" mysql -h127.0.0.1 -u"$DB_USER" -p"$DB_USER" -e "SELECT 1" "$DB_NAME" >/dev/null 2>&1; then
      echo "ready: $URL"
    else
      echo "not running"
      exit 1
    fi
    ;;
  *)
    echo "usage: $0 {up|down|status}" >&2
    exit 2
    ;;
esac
