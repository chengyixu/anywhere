#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
: "${DEVELOPER_DIR:?select an already installed Xcode developer directory}"
bash "$ROOT/ios/scripts/verify.sh"
# Optional local simulator signing only, never a provisioning portal request.
if [[ -n "${ANYWHERE_DEVELOPMENT_TEAM:-}" ]]; then
  xcodebuild -project "$ROOT/ios/Anywhere.xcodeproj" -scheme Anywhere -configuration Debug \
    -sdk iphonesimulator -destination 'generic/platform=iOS Simulator' \
    -derivedDataPath "$ROOT/artifacts/ios-signed" CODE_SIGNING_ALLOWED=YES CODE_SIGNING_REQUIRED=YES \
    CODE_SIGN_IDENTITY='Apple Development' DEVELOPMENT_TEAM="$ANYWHERE_DEVELOPMENT_TEAM" build
fi
