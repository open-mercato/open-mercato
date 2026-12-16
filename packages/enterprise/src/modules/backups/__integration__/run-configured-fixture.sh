#!/usr/bin/env bash
set -euo pipefail

cd "$(git rev-parse --show-toplevel)"
umask 077

fixture_dir="$(mktemp -d)"
source_container=
cleanup() {
  if [[ -n "$source_container" ]]; then
    docker stop --time 3 "$source_container" >/dev/null || true
  fi
  find "$fixture_dir" -depth -delete
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
mkdir "$fixture_dir/archive" "$fixture_dir/workspace" "$fixture_dir/bin"

docker_binary="$(type -P docker)"
source_password="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(24).toString("hex"))')"
source_container="$(POSTGRES_PASSWORD="$source_password" docker run --rm --detach \
  --env POSTGRES_USER=backup_test --env POSTGRES_PASSWORD --env POSTGRES_DB=backup_test \
  --publish 127.0.0.1::5432 postgres:16)"
source_port="$(docker port "$source_container" 5432/tcp | cut -d: -f2)"
for attempt in {1..80}; do
  if docker exec "$source_container" pg_isready -h 127.0.0.1 -U backup_test -d backup_test >/dev/null 2>&1; then
    break
  fi
  sleep 0.25
done

docker exec "$source_container" psql -v ON_ERROR_STOP=1 -U backup_test -d backup_test \
  -c "create table fixture_rows(id bigint primary key, payload text not null); insert into fixture_rows values (1, 'configured backup fixture');"
printf '[backup_fixture]\nhost=127.0.0.1\nport=%s\ndbname=backup_test\nuser=backup_test\nsslmode=disable\n' "$source_port" > "$fixture_dir/service"
printf '127.0.0.1:%s:backup_test:backup_test:%s\n' "$source_port" "$source_password" > "$fixture_dir/password"
printf '[backup_fixture]\nhost=127.0.0.1\nport=5432\ndbname=backup_test\nuser=backup_test\nsslmode=disable\n' \
  | docker exec -i "$source_container" sh -c 'umask 077; cat > /tmp/backup-fixture-service'
printf '127.0.0.1:5432:backup_test:backup_test:%s\n' "$source_password" \
  | docker exec -i "$source_container" sh -c 'umask 077; cat > /tmp/backup-fixture-password'

for command in pg_dump pg_restore psql; do
  {
    printf '#!/bin/bash\ncommand=%q\nfixture_dir=%q\ndocker_binary=%q\nsource_container=%q\n' \
      "$command" "$fixture_dir" "$docker_binary" "$source_container"
    cat <<'EOF'
if [[ "$command" == pg_dump && -f "$fixture_dir/workspace/fail-next-post-data" ]]; then
  for argument; do
    if [[ "$argument" == --section=post-data ]]; then
      /bin/rm "$fixture_dir/workspace/fail-next-post-data"
      exit 1
    fi
  done
fi
if [[ "$command" == pg_restore && "$#" == 2 && "$1" == --list && "$2" == "$fixture_dir/workspace/"* ]]; then
  exec < "$2"
  set -- --list
fi
exec "$docker_binary" exec -i -e PGSERVICEFILE=/tmp/backup-fixture-service \
  -e PGPASSFILE=/tmp/backup-fixture-password -e PGOPTIONS -e PGCONNECT_TIMEOUT \
  -e LC_ALL -e TZ "$source_container" "$command" "$@"
EOF
  } > "$fixture_dir/bin/$command"
  chmod 700 "$fixture_dir/bin/$command"
done

BACKUP_BROWSER_TMP="$fixture_dir" node --input-type=module - <<'JS'
import { generateX25519Identity, identityToRecipient } from 'age-encryption'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

const directory = process.env.BACKUP_BROWSER_TMP
const identity = await generateX25519Identity()
const recipient = await identityToRecipient(identity)
await writeFile(join(directory, 'identity'), identity + '\n', { mode: 0o600 })
await writeFile(join(directory, 'recipients'), recipient + '\n', { mode: 0o600 })
JS

export OM_ENABLE_ENTERPRISE_MODULES=true OM_ENABLE_ENTERPRISE_MODULES_BACKUPS=true OM_BACKUPS_INTEGRATION_FIXTURE=1
export AUTO_SPAWN_WORKERS=true OM_BACKUP_S3_BUCKET=
export OM_BACKUP_SOURCE_SERVICE=backup_fixture OM_BACKUP_BINARIES_DIR="$fixture_dir/bin"
export OM_BACKUP_OUTPUT_DIR="$fixture_dir/archive" OM_BACKUP_WORKSPACE="$fixture_dir/workspace"
export OM_BACKUP_IDENTITY_FILE="$fixture_dir/identity" OM_BACKUP_RECIPIENTS_FILE="$fixture_dir/recipients"
export OM_BACKUP_RESERVE_BYTES=0 PGSERVICEFILE="$fixture_dir/service" PGPASSFILE="$fixture_dir/password"

if [[ ! -f packages/cli/dist/bin.js || ! -f packages/core/dist/generated/entities.ids.generated.js ]]; then
  yarn build:packages
  yarn generate
  yarn build:packages
else
  yarn workspace @open-mercato/enterprise build
fi

scenario='TC-BACKUPS-UI-00[12]'
if [[ "${1:-}" == "--multi-destination" ]]; then
  scenario='TC-BACKUPS-MULTI-DEST-001'
  mkdir "$fixture_dir/local"
  unset OM_BACKUP_OUTPUT_DIR
  export OM_BACKUP_DESTINATIONS=local-disk,archive-disk OM_BACKUP_DEFAULT_DESTINATION=local-disk
  export OM_BACKUP_DEST_LOCAL_DISK_PROVIDER=open-mercato/directory OM_BACKUP_DEST_LOCAL_DISK_OUTPUT_DIR="$fixture_dir/local"
  export OM_BACKUP_DEST_ARCHIVE_DISK_PROVIDER=open-mercato/directory OM_BACKUP_DEST_ARCHIVE_DISK_OUTPUT_DIR="$fixture_dir/archive"
fi

yarn test:integration:ephemeral --no-reuse-env "$scenario"
