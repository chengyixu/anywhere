#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
node scripts/guards.mjs
bash scripts/repo-guards.sh "$ROOT"
npm run contracts
node scripts/validate-openapi.mjs
npm run typecheck
bash scripts/verify-openwebui.sh
npm test
bash scripts/with-test-db.sh npm run test:integration
npm run build
node --import tsx --test web/tests/*.test.ts
python3 -I -m unittest discover -s ios/scripts -p 'test_*.py' -v
python3 -I ios/scripts/generate-models.py --schema contracts/schemas.json --output ios/Sources/AnywhereCore/Generated/Models.swift --fixtures contracts/fixtures.json --fixture-output ios/Tests/AnywhereCoreTests/Fixtures/fixtures.json --check
swift test --package-path ios
printf '%s\n' 'Source verification passed. Browser, iOS simulator build and external-account acceptance are separate explicit checks.'
