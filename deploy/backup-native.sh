#!/usr/bin/env bash
set -euo pipefail
umask 077
root=/opt/anywhere
backup=$root/backups/final-ordinary-pi-20261016
restore=anywhere_restore_native_20261016
# This release-specific snapshot runs only with its dedicated runtime quiesced.
test ! -e "$backup"
test "$(docker exec anywhere-database-1 psql -U anywhere -d postgres -Atc "SELECT count(*) FROM pg_database WHERE datname='$restore'")" = 0
test "$(docker exec anywhere-database-1 psql -U anywhere -d anywhere -Atc "SELECT count(*) FROM anywhere.runs WHERE state IN ('queued','running')")" = 0
mkdir -m 700 "$backup"
trap 'systemctl start anywhere-herdr.service' EXIT
systemctl stop anywhere-herdr.service
docker exec anywhere-database-1 pg_dump -U anywhere -d anywhere --format=custom --no-owner --no-acl > "$backup/database.dump"
tar -czf "$backup/state-and-private.tgz" -C "$root" state private pi-agent -C /root .config/herdr/sessions/anywhere/session.json
tar -czf "$backup/application-runtime.tgz" -C "$root" bin runtime releases/ordinary-pi-20261016
cp -p /etc/systemd/system/anywhere-herdr.service "$backup/anywhere-herdr.service"
readlink -f "$root/current" > "$backup/current-release.txt"
docker inspect --format '{{.Name}} {{.Config.Image}} {{.Image}} {{.HostConfig.RestartPolicy.Name}}' anywhere-core-1 anywhere-database-1 anywhere-embeddings-1 > "$backup/container-images.txt"
sha256sum "$root"/models/* > "$backup/model-checksums.txt"
for file in database.dump state-and-private.tgz application-runtime.tgz anywhere-herdr.service current-release.txt container-images.txt model-checksums.txt; do
  (cd "$backup" && sha256sum "$file") >> "$backup/SHA256SUMS"
done
tar -tzf "$backup/state-and-private.tgz" > "$backup/state-list.txt"
tar -tzf "$backup/application-runtime.tgz" > "$backup/runtime-list.txt"
systemctl start anywhere-herdr.service
trap - EXIT
docker exec anywhere-database-1 createdb -U anywhere "$restore"
docker exec -i anywhere-database-1 pg_restore -U anywhere -d "$restore" --no-owner --no-acl --exit-on-error < "$backup/database.dump"
docker exec anywhere-database-1 psql -U anywhere -d "$restore" -Atc 'SELECT json_build_object('\''resources'\'',(SELECT count(*) FROM anywhere.resources),'\''context'\'',(SELECT count(*) FROM anywhere.context),'\''bindings'\'',(SELECT count(*) FROM anywhere.bindings),'\''runs'\'',(SELECT count(*) FROM anywhere.runs),'\''secrets'\'',(SELECT count(*) FROM anywhere.channel_secrets),'\''migrations'\'',(SELECT count(*) FROM anywhere.migrations));' > "$backup/restore-result.json"
docker exec anywhere-database-1 dropdb -U anywhere "$restore"
printf 'Quiesced native recovery snapshot and isolated database restore passed.\n'
