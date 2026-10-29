#!/usr/bin/env bash
set -euo pipefail
umask 077
root=/opt/anywhere
release=$root/releases/ordinary-pi-20261016
old=$(readlink -f "$root/current")
backup=$root/backups/before-ordinary-pi-20261016
pane=${ANYWHERE_CORE_PANE:?Set the inspected dedicated Herdr pane ID}
"$root/bin/herdr" --session anywhere pane get "$pane" >/dev/null
test -d "$release/dist"
test ! -e "$backup"
mkdir -m 700 "$backup"
cp -p "$old/deploy/compose.selfhost.yaml" "$backup/compose.yaml"
printf '%s\n' "$old" > "$backup/previous-release.txt"
rollback(){
 "$root/bin/herdr" --session anywhere pane send-keys "$pane" ctrl+c >/dev/null 2>&1 || true
 ln -s "$old" "$root/current-rollback"
 mv -Tf "$root/current-rollback" "$root/current"
 docker update --restart unless-stopped anywhere-core-1 >/dev/null
 docker start anywhere-core-1 >/dev/null
}
docker update --restart=no anywhere-core-1 >/dev/null
docker stop --time 60 anywhere-core-1 >/dev/null
trap rollback ERR
docker exec anywhere-database-1 pg_dump -U anywhere -d anywhere --format=custom --no-owner --no-acl > "$backup/database.dump"
docker exec -i anywhere-database-1 pg_restore --list < "$backup/database.dump" > "$backup/database-list.txt"
tar -czf "$backup/state-and-private.tgz" -C "$root" state private
tar -tzf "$backup/state-and-private.tgz" >/dev/null
sha256sum "$backup/database.dump" "$backup/state-and-private.tgz" > "$backup/SHA256SUMS"
ln -s "$release" "$root/current-native"
mv -Tf "$root/current-native" "$root/current"
"$root/bin/herdr" --session anywhere pane run "$pane" "/opt/anywhere/bin/node /opt/anywhere/current/deploy/native-core.mjs" >/dev/null
for attempt in $(seq 1 45);do
 if "$root/bin/node" --input-type=module -e 'const r=await fetch("http://127.0.0.1:4875/api/health",{signal:AbortSignal.timeout(3000)});const h=await r.json();process.exit(r.ok&&["database","agent","archive","embeddings"].every(k=>h[k]==="ready")?0:1)' >/dev/null 2>&1;then
  trap - ERR
  printf 'Native Anywhere core is healthy in the persistent remote Herdr workspace.\n'
  exit 0
 fi
 sleep 1
done
false
