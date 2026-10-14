#!/bin/bash
set -euo pipefail
IOS_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REPOSITORY_ROOT="$(cd "$IOS_ROOT/.." && pwd)"
# Select an already installed Xcode before invocation. Never install SDKs/runtimes here.
xcodebuild -version
python3 -I -m unittest discover -s "$IOS_ROOT/scripts" -p 'test_*.py' -v
python3 -I "$IOS_ROOT/scripts/generate-models.py" \
  --schema "$REPOSITORY_ROOT/contracts/schemas.json" \
  --output "$IOS_ROOT/Sources/AnywhereCore/Generated/Models.swift" \
  --fixtures "$REPOSITORY_ROOT/contracts/fixtures.json" \
  --fixture-output "$IOS_ROOT/Tests/AnywhereCoreTests/Fixtures/fixtures.json" --check
swift test --package-path "$IOS_ROOT"
xcodegen generate --spec "$IOS_ROOT/project.yml" --project "$IOS_ROOT"
xcodebuild -project "$IOS_ROOT/Anywhere.xcodeproj" -scheme Anywhere \
  -configuration Debug -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath "$IOS_ROOT/.verify-derivedData" CODE_SIGNING_ALLOWED=NO clean build
