#!/usr/bin/env bash
set -euo pipefail

STOCK_OLD="${STOCK_OLD:?stock image the server runs today, e.g. ghcr.io/imagegenius/immich@sha256:...}"
STOCK_NEW="${STOCK_NEW:?stock image of the new upstream release}"
FORK_OLD="${FORK_OLD:?fork image built from the previous upstream release}"
FORK_NEW="${FORK_NEW:?fork image built from the new upstream release}"
PG_IMAGE="${PG_IMAGE:-ghcr.io/immich-app/postgres:18-vectorchord1.1.1-pgvector0.8.5}"
REDIS_IMAGE="${REDIS_IMAGE:-ghcr.io/valkey-io/valkey:9}"
AUTOALBUMS_IMAGE="${AUTOALBUMS_IMAGE:-salvoxia/immich-folder-album-creator}"
IMMICHFRAME_IMAGE="${IMMICHFRAME_IMAGE:-ghcr.io/immichframe/immichframe:latest}"
PORT="${PORT:-52284}"
SCENARIOS="${SCENARIOS:-stock-to-fork fork-to-fork stock-upgrade-then-fork rollback-to-stock unordered-migration unordered-control companions}"

here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
net="la-upgrade-$$"
db="la-upgrade-db-$$"
redis="la-upgrade-redis-$$"
server="la-upgrade-server-$$"
frame="la-upgrade-frame-$$"
api="http://127.0.0.1:${PORT}/api"
failures=0

cleanup() {
  docker rm -f "$frame" "$server" "$db" "$redis" >/dev/null 2>&1 || true
  docker network rm "$net" >/dev/null 2>&1 || true
  docker run --rm -v "$work:/w" --entrypoint sh "$PG_IMAGE" -c 'rm -rf /w/*' >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

log() { printf '%s\n' "$*" >&2; }
pass() { log "  PASS $*"; }
fail() { log "  FAIL $*"; failures=$((failures + 1)); }
check_denied() {
  local name=$1 actual=$2
  if [[ "$actual" == 400 || "$actual" == 404 ]]; then pass "$name ($actual)"; else fail "$name (got '$actual')"; fi
}
check() {
  local name=$1 expected=$2 actual=$3
  if [[ "$expected" == "$actual" ]]; then pass "$name"; else fail "$name (expected '$expected', got '$actual')"; fi
}

psql_q() { docker exec -i "$db" psql -U postgres -d immich -v ON_ERROR_STOP=1 -At "$@"; }

reset_stack() {
  docker rm -f "$server" "$db" "$redis" >/dev/null 2>&1 || true
  docker network create "$net" >/dev/null 2>&1 || true
  docker run --rm -v "$work:/w" --entrypoint sh "$PG_IMAGE" -c 'rm -rf /w/*' >/dev/null 2>&1 || true
  mkdir -p "$work/photos" "$work/libraries" "$work/config" "$work/assets"
  docker run -d --name "$db" --network "$net" \
    -e POSTGRES_PASSWORD=postgres -e POSTGRES_USER=postgres -e POSTGRES_DB=immich "$PG_IMAGE" >/dev/null
  docker run -d --name "$redis" --network "$net" "$REDIS_IMAGE" >/dev/null
  for _ in $(seq 1 60); do
    docker exec "$db" pg_isready -U postgres -d immich >/dev/null 2>&1 && psql_q -c 'select 1' >/dev/null 2>&1 && return
    sleep 1
  done
  log "postgres did not start"
  exit 1
}

start_server() {
  local image=$1
  shift
  docker rm -f "$server" >/dev/null 2>&1 || true
  docker run -d --name "$server" --network "$net" -p "127.0.0.1:${PORT}:8080" \
    -e DB_HOSTNAME="$db" -e DB_USERNAME=postgres -e DB_PASSWORD=postgres -e DB_DATABASE_NAME=immich \
    -e REDIS_HOSTNAME="$redis" -e IMMICH_MEDIA_LOCATION=/photos -e TZ=UTC \
    -e IMMICH_CONFIG_MACHINE_LEARNING_ENABLED=false \
    -v "$work/photos:/photos" -v "$work/libraries:/libraries" -v "$work/config:/config" \
    "$@" "$image" >/dev/null
  for _ in $(seq 1 180); do
    if curl -fs "$api/server/ping" >/dev/null 2>&1; then
      sleep 2
      return 0
    fi
    if [[ -z $(docker ps -q -f "name=^${server}$") ]]; then break; fi
    sleep 1
  done
  return 1
}

server_logs() { docker logs "$server" 2>&1; }
stop_server() { docker rm -f "$server" >/dev/null 2>&1 || true; }

start_or_fail() {
  local label=$1
  shift
  if start_server "$@"; then
    pass "$label starts"
    local logs
    logs=$(server_logs)
    if grep -qE 'Migration ".*" failed|Migrations failed' <<<"$logs"; then fail "$label migrations"; fi
  else
    fail "$label starts"
    server_logs | tail -n 20 >&2 || true
    return 1
  fi
}

json() { curl -fsS -H 'Content-Type: application/json' "$@"; }
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

login() {
  json -X POST "$api/auth/login" -d "{\"email\":\"$1\",\"password\":\"$2\"}" | jq -r .accessToken
}

unlock() {
  json -X POST "$api/auth/session/unlock" -H "Authorization: Bearer $1" -d '{"pinCode":"123456"}' >/dev/null
}

png() {
  python3 - "$1" "$2" <<'EOF'
import struct, sys, zlib
r, g, b = (int(x) for x in sys.argv[2].split(','))
raw = b''.join(b'\x00' + bytes((r, g, b)) * 16 for _ in range(16))
chunk = lambda t, d: struct.pack('>I', len(d)) + t + d + struct.pack('>I', zlib.crc32(t + d) & 0xffffffff)
open(sys.argv[1], 'wb').write(b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('>IIBBBBB', 16, 16, 8, 2, 0, 0, 0))
  + chunk(b'IDAT', zlib.compress(raw)) + chunk(b'IEND', b''))
EOF
}

upload() {
  local token=$1 name=$2 color=$3 visibility=$4
  png "$work/assets/$name.png" "$color"
  curl -fsS -X POST "$api/assets" -H "Authorization: Bearer $token" \
    -F "assetData=@$work/assets/$name.png" -F "deviceAssetId=$name" -F deviceId=upgrade-test \
    -F fileCreatedAt=2024-01-01T00:00:00Z -F fileModifiedAt=2024-01-01T00:00:00Z \
    -F "visibility=$visibility" | jq -r .id
}

seed() {
  json -X POST "$api/auth/admin-sign-up" -d '{"email":"owner@example.test","password":"owner-pw","name":"Owner"}' >/dev/null
  OWNER=$(login owner@example.test owner-pw)
  json -X POST "$api/admin/users" -H "Authorization: Bearer $OWNER" \
    -d '{"email":"friend@example.test","password":"friend-pw","name":"Friend"}' >/dev/null
  FRIEND_ID=$(json "$api/admin/users" -H "Authorization: Bearer $OWNER" | jq -r '.[] | select(.email=="friend@example.test") | .id')
  json -X POST "$api/auth/pin-code" -H "Authorization: Bearer $OWNER" -d '{"pinCode":"123456"}' >/dev/null

  NORMAL1=$(upload "$OWNER" normal1 '10,200,10' timeline)
  NORMAL2=$(upload "$OWNER" normal2 '10,10,200' timeline)
  ARCHIVED=$(upload "$OWNER" archived '200,200,10' archive)
  unlock "$OWNER"
  LOCKED1=$(upload "$OWNER" locked1 '200,10,10' locked)
  LOCKED2=$(upload "$OWNER" locked2 '150,10,60' locked)

  TRIP=$(json -X POST "$api/albums" -H "Authorization: Bearer $OWNER" \
    -d "{\"albumName\":\"Trip\",\"assetIds\":[\"$NORMAL1\"],\"albumUsers\":[{\"userId\":\"$FRIEND_ID\",\"role\":\"editor\"}]}" | jq -r .id)
  json -X POST "$api/albums" -H "Authorization: Bearer $OWNER" -d "{\"albumName\":\"Solo\",\"assetIds\":[\"$NORMAL2\",\"$ARCHIVED\"]}" >/dev/null
  json -X POST "$api/shared-links" -H "Authorization: Bearer $OWNER" -d "{\"type\":\"ALBUM\",\"albumId\":\"$TRIP\"}" >/dev/null
  json -X POST "$api/partners" -H "Authorization: Bearer $OWNER" -d "{\"sharedWithId\":\"$FRIEND_ID\"}" >/dev/null
  API_KEY=$(json -X POST "$api/api-keys" -H "Authorization: Bearer $OWNER" -d '{"name":"automation","permissions":["all"]}' | jq -r .secret)
}

snapshot() {
  psql_q <<'EOF'
select json_build_object(
  'users', (select count(*) from "user"),
  'assets', (select json_object_agg(visibility, n) from (select visibility::text, count(*) n from asset group by 1 order by 1) v),
  'albums', (select json_agg("albumName" order by "albumName") from album),
  'albumAssets', (select count(*) from album_asset),
  'albumUsers', (select count(*) from album_user),
  'sharedLinks', (select count(*) from shared_link),
  'partners', (select count(*) from partner),
  'apiKeys', (select count(*) from api_key),
  'sessions', (select count(*) from session)
);
EOF
}

normalize() { jq -cS 'del(.sessions)'; }

has_column() {
  psql_q -c "select count(*) from information_schema.columns where table_name='album' and column_name='isLocked'"
}

fork_migration_rows() {
  psql_q -c "select count(*) from kysely_migrations where name = '1797600000000-AddAlbumIsLocked'"
}

create_locked_album() {
  local token
  token=$(login owner@example.test owner-pw)
  unlock "$token"
  json -X POST "$api/albums" -H "Authorization: Bearer $token" \
    -d "{\"albumName\":\"Secret\",\"isLocked\":true,\"assetIds\":[\"$LOCKED1\",\"$NORMAL1\"]}" | jq -r .id
}

check_fork_rules() {
  local label=$1 locked_album=${2:-}
  local token plain friend
  token=$(login owner@example.test owner-pw)
  plain=$(login owner@example.test owner-pw)
  friend=$(login friend@example.test friend-pw)
  unlock "$token"

  check "$label: api key album list has no locked album" "[]" \
    "$(curl -fsS -H "x-api-key: $API_KEY" "$api/albums" | jq -c '[.[] | select(.isLocked)]')"
  check "$label: api key cannot list locked albums" 401 "$(status -H "x-api-key: $API_KEY" "$api/albums?isLocked=true")"
  check "$label: session without PIN cannot list locked albums" 401 \
    "$(status -H "Authorization: Bearer $plain" "$api/albums?isLocked=true")"
  check "$label: api key cannot read locked asset" 400 "$(status -H "x-api-key: $API_KEY" "$api/assets/$LOCKED1")"
  check "$label: partner cannot read locked asset" 400 "$(status -H "Authorization: Bearer $friend" "$api/assets/$LOCKED1")"
  check "$label: normal albums still listed" '["Solo","Trip"]' \
    "$(curl -fsS -H "x-api-key: $API_KEY" "$api/albums" | jq -c '[.[].albumName] | sort')"
  check "$label: shared album still visible to friend" 200 \
    "$(status -H "Authorization: Bearer $friend" "$api/albums/$TRIP")"

  if [[ -n "$locked_album" ]]; then
    check "$label: unlocked owner lists the locked album" "Secret:1" \
      "$(curl -fsS -H "Authorization: Bearer $token" "$api/albums?isLocked=true" | jq -r '.[] | "\(.albumName):\(.assetCount)"')"
    for path in "albums/$locked_album" "albums/$locked_album/contributions" "albums/$locked_album/map-markers"; do
      check_denied "$label: api key denied /$path" "$(status -H "x-api-key: $API_KEY" "$api/$path")"
    done
    check "$label: friend denied locked album" 400 "$(status -H "Authorization: Bearer $friend" "$api/albums/$locked_album")"
    check "$label: locked album cannot be shared" 400 "$(status -X PUT -H 'Content-Type: application/json' \
      -H "Authorization: Bearer $token" "$api/albums/$locked_album/users" \
      -d "{\"albumUsers\":[{\"userId\":\"$FRIEND_ID\",\"role\":\"viewer\"}]}")"
  else
    local fresh
    fresh=$(create_locked_album)
    check "$label: new locked album holds only the locked asset" 1 \
      "$(curl -fsS -H "Authorization: Bearer $token" "$api/albums/$fresh" | jq -r .assetCount)"
    check "$label: api key denied new locked album" 400 "$(status -H "x-api-key: $API_KEY" "$api/albums/$fresh")"
    json -X DELETE "$api/albums/$fresh" -H "Authorization: Bearer $token" >/dev/null
  fi
}

scenario_stock_to_fork() {
  log "== stock (today) -> fork (new)"
  reset_stack
  start_or_fail "stock old" "$STOCK_OLD" || return
  seed
  local before
  before=$(snapshot | normalize)
  log "  seeded: $before"
  stop_server
  start_or_fail "fork new" "$FORK_NEW" || return
  check "fork migration applied once" 1 "$(fork_migration_rows)"
  check "existing data unchanged" "$before" "$(snapshot | normalize)"
  check "existing albums are not locked" 0 "$(psql_q -c 'select count(*) from album where "isLocked"')"
  check_fork_rules "stock->fork"
}

scenario_fork_to_fork() {
  log "== stock (today) -> fork (old) -> fork (new)"
  reset_stack
  start_or_fail "stock old" "$STOCK_OLD" || return
  seed
  stop_server
  start_or_fail "fork old" "$FORK_OLD" || return
  local album before
  album=$(create_locked_album)
  check_fork_rules "fork old" "$album"
  before=$(snapshot | normalize)
  stop_server
  start_or_fail "fork new" "$FORK_NEW" || return
  check "no migration re-run" 1 "$(fork_migration_rows)"
  check "data unchanged across fork upgrade" "$before" "$(snapshot | normalize)"
  check "locked album kept its flag" "t" "$(psql_q -c "select \"isLocked\" from album where id = '$album'")"
  check_fork_rules "fork old->new" "$album"
}

scenario_stock_upgrade_then_fork() {
  log "== stock (today) -> stock (new) -> fork (new)"
  reset_stack
  start_or_fail "stock old" "$STOCK_OLD" || return
  seed
  stop_server
  start_or_fail "stock new" "$STOCK_NEW" || return
  local before
  before=$(snapshot | normalize)
  stop_server
  start_or_fail "fork new" "$FORK_NEW" || return
  check "fork migration applied once" 1 "$(fork_migration_rows)"
  check "data unchanged" "$before" "$(snapshot | normalize)"
  check_fork_rules "stock new->fork"
}

scenario_rollback_to_stock() {
  log "== fork (new) with a locked album -> rollback.sql -> stock (new)"
  reset_stack
  start_or_fail "stock old" "$STOCK_OLD" || return
  seed
  stop_server
  start_or_fail "fork new" "$FORK_NEW" || return
  create_locked_album >/dev/null
  local before
  before=$(snapshot | normalize | jq -cS '.albums -= ["Secret"] | .albumAssets -= 1 | .albumUsers -= 1')
  stop_server
  psql_q <"$here/rollback.sql" >/dev/null
  check "column dropped" 0 "$(has_column)"
  check "fork migration row removed" 0 "$(fork_migration_rows)"
  start_or_fail "stock new after rollback" "$STOCK_NEW" || return
  check "only the locked album was removed" "$before" "$(snapshot | normalize)"
  check "locked assets stay in the locked folder" 2 \
    "$(psql_q -c "select count(*) from asset where visibility = 'locked'")"
  check "stock server lists normal albums" '["Solo","Trip"]' \
    "$(curl -fsS -H "x-api-key: $API_KEY" "$api/albums" | jq -c '[.[].albumName] | sort')"
  stop_server
  start_or_fail "fork new again after rollback" "$FORK_NEW" || return
  check "fork migration re-applied" 1 "$(fork_migration_rows)"
}

scenario_unordered_migration() {
  log "== fork (new) picks up an upstream migration that sorts before its own"
  reset_stack
  start_or_fail "stock old" "$STOCK_OLD" || return
  seed
  stop_server
  start_or_fail "fork new" "$FORK_NEW" || return
  stop_server
  local fake="$work/1797599999999-UpgradeTestUnordered.js"
  cat >"$fake" <<'EOF'
import { sql } from 'kysely';
export async function up(db) {
  await sql`CREATE TABLE "upgrade_test_unordered" ("id" int)`.execute(db);
}
export async function down(db) {
  await sql`DROP TABLE "upgrade_test_unordered"`.execute(db);
}
EOF
  start_or_fail "fork new with an earlier-sorting migration" "$FORK_NEW" \
    -v "$fake:/app/immich/server/dist/schema/migrations/1797599999999-UpgradeTestUnordered.js" || return
  check "earlier-sorting migration ran" 1 \
    "$(psql_q -c "select count(*) from information_schema.tables where table_name = 'upgrade_test_unordered'")"
  check_fork_rules "unordered"
}

scenario_unordered_control() {
  log "== control: stock (new) refuses a migration that sorts before an applied one"
  reset_stack
  start_or_fail "stock new" "$STOCK_NEW" || return
  stop_server
  local last fake
  last=$(psql_q -c 'select name from kysely_migrations order by name desc limit 1')
  fake="$work/$((${last%%-*} - 1))-UpgradeTestControl.js"
  printf 'export async function up() {}\nexport async function down() {}\n' >"$fake"
  if start_server "$STOCK_NEW" -v "$fake:/app/immich/server/dist/schema/migrations/$(basename "$fake")"; then
    fail "stock refused the earlier-sorting migration"
    return
  fi
  local logs
  logs=$(server_logs)
  if grep -q 'corrupted migrations' <<<"$logs"; then
    pass "stock refused the earlier-sorting migration"
  else
    fail "stock failed for another reason"
    grep -iE 'migrat|error' <<<"$logs" | tail -n 8 >&2 || true
  fi
}

scenario_companions() {
  log "== companion apps against fork (new): folder album creator and ImmichFrame"
  reset_stack
  start_or_fail "stock old" "$STOCK_OLD" || return
  seed
  stop_server
  start_or_fail "fork new" "$FORK_NEW" || return
  create_locked_album >/dev/null

  local owner_id albums_before out
  owner_id=$(psql_q -c "select id from \"user\" where email = 'owner@example.test'")
  albums_before=$(psql_q -c 'select count(*) from album')
  if out=$(docker run --rm --network "$net" -e API_URL="http://$server:8080/api" -e API_KEY="$API_KEY" \
    -e ROOT_PATH="/photos/upload/$owner_id" -e ALBUM_LEVELS=1 -e UNATTENDED=1 -e FIND_ASSETS_IN_ALBUMS=true \
    --entrypoint /script/immich_auto_album.sh "$AUTOALBUMS_IMAGE" 2>&1); then
    pass "folder album creator run completes"
  else
    fail "folder album creator run completes"
    tail -n 15 <<<"$out" >&2
  fi
  local created
  created=$(psql_q -c "select count(*) from album")
  if ((created > albums_before)); then pass "folder album creator created albums"; else fail "folder album creator created albums"; fi
  check "folder album creator never adds locked assets" 0 \
    "$(psql_q -c "select count(*) from album_asset aa join album a on a.id = aa.\"albumId\" join asset s on s.id = aa.\"assetId\" where not a.\"isLocked\" and s.visibility = 'locked'")"
  check "folder album creator did not touch the locked album" 1 \
    "$(psql_q -c "select count(*) from album_asset aa join album a on a.id = aa.\"albumId\" where a.\"isLocked\"")"

  mkdir -p "$work/frame" && chmod 777 "$work/frame"
  printf 'Accounts:\n  - ImmichServerUrl: "http://%s:8080"\n    ApiKey: "%s"\n    ShowArchived: true\n' \
    "$server" "$API_KEY" >"$work/frame/Settings.yml"
  docker run -d --name "$frame" --network "$net" -p "127.0.0.1:$((PORT + 1)):8080" \
    -v "$work/frame:/app/Config" "$IMMICHFRAME_IMAGE" >/dev/null
  local served=0 locked_seen=0 id
  for _ in $(seq 1 60); do
    curl -fs "http://127.0.0.1:$((PORT + 1))/api/Asset/RandomImageAndInfo?clientIdentifier=upgrade-test" -o "$work/frame.json" 2>/dev/null && break
    sleep 1
  done
  for _ in $(seq 1 30); do
    if curl -fs "http://127.0.0.1:$((PORT + 1))/api/Asset/RandomImageAndInfo?clientIdentifier=upgrade-test" -o "$work/frame.json"; then
      served=$((served + 1))
      id=$(jq -r '.imageInfo.id // .id // empty' "$work/frame.json" 2>/dev/null || true)
      [[ "$id" == "$LOCKED1" || "$id" == "$LOCKED2" ]] && locked_seen=$((locked_seen + 1))
      grep -q "$LOCKED1\|$LOCKED2" "$work/frame.json" && locked_seen=$((locked_seen + 1))
    fi
  done
  if ((served > 0)); then pass "ImmichFrame serves images ($served/30)"; else fail "ImmichFrame serves images"; docker logs "$frame" 2>&1 | grep -vE '^\s+at ' | cut -c1-200 | tail -n 5 >&2 || true; fi
  check "ImmichFrame never serves a locked asset" 0 "$locked_seen"
  docker rm -f "$frame" >/dev/null 2>&1 || true
}

if [[ "${BASH_SOURCE[0]}" != "$0" ]]; then
  return 0
fi

for scenario in $SCENARIOS; do
  "scenario_${scenario//-/_}" || fail "$scenario aborted"
done

if ((failures > 0)); then
  log "$failures check(s) failed"
  exit 1
fi
log "all upgrade paths passed"
