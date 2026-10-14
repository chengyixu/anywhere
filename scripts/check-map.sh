#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENGINE="${OWLSPACE_MAP_DIR:-}"
if [[ -z "$ENGINE" ]]; then
  printf '%s\n' 'Set OWLSPACE_MAP_DIR to the installed OwlSpace resources/sector_map directory.' >&2
  exit 1
fi
OUT="${ANYWHERE_MAP_EVIDENCE_DIR:-$ROOT/artifacts/map}"
mkdir -p "$OUT"
python3 "$ENGINE/cli.py" list --repo "$ROOT" --json >"$OUT/list.json"
python3 "$ENGINE/cli.py" contextmap --repo "$ROOT" --json >"$OUT/contextmap.json"
python3 -I - "$ROOT/.sectormap.json" "$OUT/list.json" "$OUT/contextmap.json" <<'PY'
import json,sys
profile,listing,context=[json.load(open(p)) for p in sys.argv[1:]]
serialized=json.dumps(listing)
missing=[s['id'] for s in profile['sectors'] if s['id'] not in serialized]
if missing:raise SystemExit('Map fallback or missing sectors: '+', '.join(missing))
findings=context.get('findings',context.get('contextmap',{}).get('findings',[]))
if findings:raise SystemExit('Map boundary findings: '+json.dumps(findings))
print('Map resolved every declared sector with zero context findings.')
PY
