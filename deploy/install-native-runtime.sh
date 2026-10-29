#!/usr/bin/env bash
set -euo pipefail
# Install only the pinned native runtime; no application/provider configuration changes.
root=${ANYWHERE_ROOT:-/opt/anywhere}
test "$(uname -m)" = x86_64
test -d "$root"
mkdir -p "$root/bin" "$root/downloads"
download=$(mktemp -d "$root/downloads/herdr-0.9.5.XXXXXX")
curl --fail --location --proto '=https' --tlsv1.2 --max-time 120 \
  https://github.com/herdrdev/herdr/releases/download/v0.9.5/herdr-linux-x86_64 \
  --output "$download/herdr-linux-x86_64"
printf '%s  %s\n' 14d9e8bc8b4a9e0118d77c32266f76d461f09b40342eb23752960bd89f59929d "$download/herdr-linux-x86_64" | sha256sum --check --strict
install -m 0755 "$download/herdr-linux-x86_64" "$root/bin/herdr"
# Reuse the verified Node 24 runtime already serving Anywhere.
docker cp anywhere-core-1:/usr/local/bin/node "$root/bin/node"
chmod 0755 "$root/bin/node"
"$root/bin/node" --version
"$root/bin/herdr" --version
