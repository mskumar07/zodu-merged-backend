#!/usr/bin/env bash
# Run once on the server, before switching to docker-compose.server.yml:
#
#   bash scripts/setup-server-env.sh docker-compose.yml     # the OLD compose file
#
# Copies the database, app and MinIO secrets out of the old file into ./env/,
# then generates the service tokens, Redis password and signing key.
# Existing files are kept, so it is safe to run again. Prints no secret.
set -euo pipefail

OLD="${1:-docker-compose.yml}"
[[ -f "$OLD" ]] || { echo "not found: $OLD" >&2; exit 1; }
cd "$(dirname "$0")/.."
umask 077
mkdir -p env

# First value of a key in the old file, without quotes or trailing comment.
old() {
  local v
  v="$(grep -m1 -E "^[[:space:]]+$1:" "$OLD" | tr -d '\r' \
      | sed -E "s/^[^:]+:[[:space:]]*//; s/[[:space:]]+#.*$//; s/[[:space:]]+$//; s/^'(.*)'$/\1/; s/^\"(.*)\"$/\1/")" || true
  [[ -n "$v" ]] || { echo "$1 not found in $OLD" >&2; return 1; }
  printf '%s' "$v"
}

create() {  # create <file> <line>...
  local file="$1"; shift
  if [[ -f "$file" ]]; then echo "kept $file"; return; fi
  printf '%s\n' "$@" > "$file"
  echo "created $file"
}

db_user="$(old DB_USERNAME)"; db_pass="$(old DB_PASSWORD)"
app_secret="$(old APP_SECRET)"
minio_key="$(old MINIO_ACCESSKEY)"; minio_secret="$(old MINIO_SECRETKEY)"

create env/common.prod.env "DB_USERNAME=$db_user" "DB_PASSWORD=$db_pass"
create env/app.prod.env "APP_SECRET=$app_secret"
create env/minio.prod.env "MINIO_ACCESSKEY=$minio_key" "MINIO_SECRETKEY=$minio_secret"
create env/admin-service.prod.env "APP_SECRET=$(openssl rand -hex 32)"
create env/file-service.prod.env "FILE_LINK_SECRET=$(openssl rand -hex 32)"
# gen-secrets adds REDIS_URL to this one.
create env/api-gateway.prod.env "# gateway"

bash scripts/gen-secrets.sh prod
