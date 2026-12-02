#!/usr/bin/env bash
set -euo pipefail

# Build a Release archive of Hivra iOS and upload to TestFlight via App Store Connect API key.
#
# Required env vars:
#   ASC_KEY_PATH                      Path to AuthKey_<KEYID>.p8
#   ASC_KEY_ID                        App Store Connect API Key ID
#   ASC_ISSUER_ID                     App Store Connect API Issuer ID
#   CLERK_PUBLISHABLE_KEY_PRODUCTION  Production Clerk publishable key embedded in Info.plist
#
# Optional flags:
#   --archive-only Build and verify the Release .xcarchive without uploading to TestFlight.

ARCHIVE_ONLY=false
for arg in "$@"; do
  case "$arg" in
    --archive-only) ARCHIVE_ONLY=true ;;
    *)
      echo "Unknown argument: $arg" >&2
      exit 2
      ;;
  esac
done

if [[ -z "${ASC_KEY_PATH:-}" || -z "${ASC_KEY_ID:-}" || -z "${ASC_ISSUER_ID:-}" || -z "${CLERK_PUBLISHABLE_KEY_PRODUCTION:-}" ]]; then
  echo "Usage: ASC_KEY_PATH=... ASC_KEY_ID=... ASC_ISSUER_ID=... CLERK_PUBLISHABLE_KEY_PRODUCTION=... $0 [--archive-only]" >&2
  exit 2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IOS_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$IOS_DIR"

echo "==> 1/4 Running HivraIOSCore Swift tests"
(cd Packages/HivraIOSCore && swift test)

echo "==> 2/4 Generating Xcode project via XcodeGen"
xcodegen generate

rm -rf build/HivraIOS.xcarchive build/export
mkdir -p build

echo "==> 3/4 Archiving HivraIOS (Release, generic/platform=iOS)"
xcodebuild archive \
  -project HivraIOS.xcodeproj \
  -scheme HivraIOS \
  -configuration Release \
  -destination 'generic/platform=iOS' \
  -archivePath build/HivraIOS.xcarchive \
  -allowProvisioningUpdates \
  -authenticationKeyPath "$ASC_KEY_PATH" \
  -authenticationKeyID "$ASC_KEY_ID" \
  -authenticationKeyIssuerID "$ASC_ISSUER_ID" \
  CLERK_PUBLISHABLE_KEY_PRODUCTION="$CLERK_PUBLISHABLE_KEY_PRODUCTION" \
  | tail -n 60

APP_PATH="build/HivraIOS.xcarchive/Products/Applications/Hivra.app"
if [[ ! -f "$APP_PATH/PrivacyInfo.xcprivacy" ]]; then
  echo "ERROR: PrivacyInfo.xcprivacy missing from archive!" >&2
  exit 1
fi
echo "[ok] PrivacyInfo.xcprivacy present in archive ($(wc -c < "$APP_PATH/PrivacyInfo.xcprivacy" | tr -d ' ') bytes)"
codesign -dv --entitlements - "$APP_PATH" 2>&1 | head -n 40 || true

if [[ "$ARCHIVE_ONLY" == "true" ]]; then
  echo "==> Archive-only mode complete: $IOS_DIR/build/HivraIOS.xcarchive"
  exit 0
fi

echo "==> 4/4 Exporting & uploading archive to TestFlight"
xcodebuild -exportArchive \
  -archivePath build/HivraIOS.xcarchive \
  -exportOptionsPlist ExportOptions.plist \
  -exportPath build/export \
  -allowProvisioningUpdates \
  -authenticationKeyPath "$ASC_KEY_PATH" \
  -authenticationKeyID "$ASC_KEY_ID" \
  -authenticationKeyIssuerID "$ASC_ISSUER_ID" \
  | tail -n 60

echo "==> TestFlight upload complete!"
