# Hivra for iOS

Native SwiftUI iPhone app (`cloud.hivra.app`) built over Hivra's existing control plane (`/api/mobile/*`, `/api/instances/*`, `/api/billing/usage`, and `/api/hivra/agents`).

## Requirements

- macOS with Xcode 16+ / iOS 17+ SDK
- `xcodegen` (`brew install xcodegen`)
- Apple Developer Team `9SB4XNH8C5` for device signing & TestFlight

## Project Layout

- `project.yml` — XcodeGen specification (`cloud.hivra.app`, automatic signing for team `9SB4XNH8C5`, links `HivraIOSCore` + `ClerkKit` 1.7.5).
- `Packages/HivraIOSCore/` — Pure Swift 6 library (models, `HivraAPIClient`, `HivraGatewaySocket`, `DeepLinkRouter`, `LaunchPollingPolicy`) with unit tests runnable on macOS via `swift test`.
- `App/` — SwiftUI Editorial Vellum app (Auth, Consumer Onboarding, StoreKit 2 Paywall, Native WebSocket Chat with Approval & Clarify cards, Approvals Inbox, optional Power-User Fleet tab, Settings & Account Deletion).
- `StoreKit/Hivra.storekit` — Local StoreKit 2 test configuration matching all four backend IAP product IDs (`cloud.hivra.pro.{monthly,yearly}`, `cloud.hivra.power.{monthly,yearly}`).

## Commands

### Run core unit tests
```bash
cd apps/ios/HivraIOS/Packages/HivraIOSCore
swift test
```

### Generate Xcode project & build for iOS
```bash
cd apps/ios/HivraIOS
xcodegen generate
xcodebuild -project HivraIOS.xcodeproj -scheme HivraIOS -destination 'generic/platform=iOS' build
```

### Build & install on a paired physical iPhone
```bash
cd apps/ios/HivraIOS
xcodegen generate
xcodebuild -project HivraIOS.xcodeproj -scheme HivraIOS \
  -destination 'id=<DEVICE_UDID>' \
  -allowProvisioningUpdates build
```

### TestFlight archive checklist
1. Enable **Sign in with Apple** and **Push Notifications** for `cloud.hivra.app` in Apple Developer Portal.
2. Create the four auto-renewable subscriptions in App Store Connect (`cloud.hivra.pro.monthly`, `cloud.hivra.pro.yearly`, `cloud.hivra.power.monthly`, `cloud.hivra.power.yearly`) and point ASSN v2 webhooks at `https://hivra.cloud/api/webhooks/apple` (and Canary for sandbox).
3. Configure `APPLE_APNS_KEY_ID`, `APPLE_APNS_TEAM_ID`, and `APPLE_APNS_PRIVATE_KEY` in Vercel environment variables for direct APNs notifications.
4. Archive in Release configuration (`xcodebuild archive`) and upload to TestFlight via Xcode Organizer or `xcrun altool` / App Store Connect API.
