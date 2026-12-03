# Hivra iOS App — Design & Architecture Specification

**Date:** 2026-11-30  
**Status:** Approved for implementation (`mobile_app_development` branch)  
**Target Platform:** iOS 17.0+ (SwiftUI, Swift 6)  
**Bundle Identifier:** `cloud.hivra.app`  
**Apple Developer Team:** `9SB4XNH8C5`

---

## 1. Product Vision

Hivra for iPhone brings Hivra's always-on AI specialists to everyone—without requiring anyone to understand servers, VMs, vCPUs, RAM, API keys, or cloud providers.

Two cleanly separated modes live over the same real Hivra control plane:

1. **Consumer Experience (Default):** Pick a specialist (Bea, Sloane, Pike, Marlo, Sable, Lane, or build your own), name them, subscribe with Apple In-App Purchase, and chat over a native real-time WebSocket stream with inline approvals, clarifications, and push notifications.
2. **Power-User Mode (Optional Toggle in Settings):** For existing Hivra web/Mac operators, unlocks a fourth **Fleet** tab showing all `hivra_agents` and `hermes_instances` computers and agents (Claude Code, Codex, Ubuntu Desktop, Windows, Omarchy, Aeon, OpenClaw, Agent Zero), observed compute specs, wake/lifecycle actions, and authenticated web-surface handoff.

Non-negotiable Hivra principles:
- **The UI tells the truth.** Never fabricate progress percentages, queued execution, or completion. Every status badge and provisioning step reflects observed server state.
- **One platform, not another lane.** The app uses the existing `/api/mobile/*`, `/api/instances/*`, `/api/billing/usage`, and `/api/hivra/agents` contracts—it never forks provisioning or billing logic.
- **No silent downgrades or hidden billing.** StoreKit 2 purchases are server-verified via `POST /api/mobile/iap/attach` before unlocking launches.

---

## 2. Visual Design System — Hivra Editorial Vellum

Consistent with `apps/macos/HivraMac/Sources/HivraMac/HivraDesign.swift` and `dashboard/src/app/globals.css`:

| Token | Light Mode (Vellum) | Dark Mode (Graphite) | Usage |
| --- | --- | --- | --- |
| `background` | `#FDFCF9` | `#0D0D0D` | Root screen canvas |
| `surface` | `#F6F4EF` | `#141414` | Cards, composer, grouped panels |
| `elevated` | `#FFFFFF` | `#1A1A1A` | Raised interactive cards, sheets |
| `foreground` | `#1A1A1A` | `#FDFCF9` | Primary ink typography |
| `secondaryForeground` | `ink @ 70%` | `cream @ 75%` | Supporting body text |
| `mutedForeground` | `ink @ 45%` | `cream @ 45%` | Metadata, timestamps, captions |
| `border` | `ink @ 12%` | `cream @ 12%` | Crisp 1pt etched card hairlines |
| `crimson` | `#FF2C2D` | `#FF3A3B` | Brand accent, eyebrow labels, destructive states |
| `emerald` | `#22C55E` | `#22C55E` | Online / running / approved |
| `amber` | `#C5A059` | `#D4AF37` | Warming / provisioning / awaiting approval |

### Typography & Ergonomics
- **Wordmark:** `H.` in italic `.serif` + `HIVRA` in tracked uppercase sans.
- **Display headlines:** `.serif` regular (`28–34pt`), tight leading, editorial calm.
- **Eyebrows & status tags:** `.monospaced` `10–11pt`, uppercase, `1.2pt` tracking.
- **Body & chat prose:** System geometric sans (`15–16pt`), comfortable line spacing.
- **Layout hygiene:** Every interactive target >= 44×44 pt. Zero `.scaledToFill()` children directly inside `ZStack` (use `Color.clear.overlay(...)`). Tactile haptics on specialist selection, launch confirmation, approval actions, and send.

---

## 3. Information Architecture & Screen Inventory

### 3.1 Authentication (`AuthFlowView`)
- Editorial Vellum welcome screen with Hivra mark and clear value proposition.
- **Sign in with Apple** (mandatory per App Store Guideline 4.8) via native Clerk iOS SDK (`ClerkKit`).
- **Continue with Email** (passwordless 6-digit email verification code via `ClerkKit`).
- Environment switcher (Canary vs Production) available only in Debug builds.

### 3.2 Consumer Onboarding Wizard (`OnboardingWizardView`)
Shown automatically when a signed-in user has zero specialists or taps **+ Add Specialist**:
1. **Pick Your Specialist:** Loads `GET /api/mobile/personas` (Bea, Sloane, Pike, Marlo, Sable, Lane + Build your own). Custom option reveals Name, Emoji, and Expertise fields. Zero technical jargon.
2. **Make Them Yours:** Specialist name, optional quick context ("Who are you?", "What are you working on?"), and tappable `suggestedFirstTasks` starter chips (or custom first task).
3. **Subscription Gate (`PaywallView`):** Checks `GET /api/billing/usage` (`subscribed && plan.key != "free" && status != "trialing"`). Unentitled users see the native StoreKit 2 paywall:
   - **Pro** (`cloud.hivra.pro.monthly`, `cloud.hivra.pro.yearly`) → `operator` plan (1 always-on specialist).
   - **Power** (`cloud.hivra.power.monthly`, `cloud.hivra.power.yearly`) → `fleet` plan (up to 5 specialists).
   - Localized StoreKit 2 pricing, intro-offer disclosure when eligible, **Restore Purchases**, Terms of Use (`https://www.apple.com/legal/internet-services/itunes/dev/stdeula/`), and Privacy Policy (`https://hivra.cloud/privacy`).
   - Purchase flow passes `VerificationResult.jwsRepresentation` to `POST /api/mobile/iap/attach` and waits for server verification before proceeding.
4. **Provisioning (`ProvisioningProgressView`):** Calls `POST /api/mobile/launch` and polls `GET /api/instances?summary=true` every 5 seconds. Displays honest observed milestones (no fake percentages), offers one-tap Push Notification opt-in ("We'll notify you when {name} is ready"), and auto-transitions into `ChatView` once `status == "running"`.

### 3.3 Main Shell (`MainTabView`)
- **Team (`TeamHomeView`):** Consumer specialist cards with live status pills (Online, Starting, Paused, Needs your OK), top attention strip when any specialist has an active `pendingPrompt`, one-tap Wake for paused/stopped specialists, pull-to-refresh, and **+ Add Specialist**.
- **Approvals (`ApprovalsInboxView`):** Dedicated inbox of every specialist waiting on user approval/clarification, with badge count on the tab and one-tap jump straight into the live interactive card in Chat.
- **Fleet (`FleetView`, visible only when Power-User Mode is ON):** Displays all `hivra_agents` (from `GET /api/hivra/agents`) and `hermes_instances` with runtime type, observed CPU/RAM, deployment location, status, and authenticated `SFSafariViewController` handoff for full web surfaces (Desktop, Terminal, Files, Launch).
- **Settings (`SettingsView` & `DeleteAccountView`):** Account info, subscription status (with "Manage in App Store" via `AppStore.showManageSubscriptions` for `apple_iap`), Appearance (System / Light / Dark), Push Notifications toggle, Power-User Mode toggle, Environment selector (Debug only), Privacy & Terms links, Sign Out, and Guideline 5.1.1(v) type-to-confirm **Delete Account** (`DELETE /api/mobile/account` with `{ "confirm": "DELETE_MY_ACCOUNT" }` and the verbatim Apple subscription cancellation reminder).

### 3.4 Native Real-Time Chat (`ChatView`)
- Acquires gateway credentials via `GET /api/instances/[id]/mobile-chat-credentials`:
  - `200` → opens `URLSessionWebSocketTask` to `wss://<host><wsPath>?token=<token>`.
  - `202` → shows honest warming banner and retries after `retryAfterMs`.
  - `400` → shows paused/stopped state with one-tap **Wake** action.
- JSON-RPC 2.0 protocol (`NousResearch/hermes-agent` `tui_gateway`):
  - Registers `client.capabilities` (`server_requests: true`, `client: { name: "hivra-ios", version, kind: "mobile" }`) upon `gateway.ready`.
  - 25-second `ping` heartbeat + exponential backoff reconnect + automatic session restore (`session.most_recent` / `session.resume` / `session.create`).
  - Streaming Markdown rendering (`message.delta` with `(turn_id, segment, offset)` deduplication + `message.complete`), collapsible reasoning drawer (`reasoning.delta`), live tool execution pills (`tool.start` / `tool.complete`), **Stop** button (`session.interrupt`), message copy, and session switcher sheet (`session.list`, `session.create`).
  - Inline **Approval Card** (`approval` server request → `once`, `session`, `always`, `deny`) and **Clarify Card** (`clarify` server request → choice chips or free text). Unsupported server requests reply `-32601` immediately so the agent never stalls.
  - Deep link support: `hivra://chat/<instanceId>` and `hivra://approval/<instanceId>`.

---

## 4. Backend Extension — Native APNs Push Support

To support native SwiftUI iOS push notifications without breaking existing Expo push callers:
- Additive migration `dashboard/supabase/migrations/20261130120000_mobile_apns_push_tokens.sql` adds `push_provider` (`'expo' | 'apns'`, default `'expo'`) and `apns_environment` (`'production' | 'sandbox' | null`) to `public.device_tokens`.
- `POST/DELETE /api/mobile/push-tokens` accepts either `{ expoPushToken, platform? }` or `{ apnsDeviceToken, apnsEnvironment?, platform? }`.
- `dashboard/src/lib/push/apns-push.ts` sends APNs notifications over native Node.js HTTP/2 (`node:http2`) with ES256 JWT (`node:crypto`) using `APPLE_APNS_KEY_ID`, `APPLE_APNS_TEAM_ID`, `APPLE_APNS_PRIVATE_KEY`, and `APPLE_BUNDLE_ID`, pruning `410`/`BadDeviceToken`/`Unregistered` tokens.
- `sendMobilePushToUser` fans out across both Expo and APNs tokens.
- `POST /api/internal/agent-notify` (`event === "prompt.pending"`) triggers an `after()` approval push deep-linking to `hivra://approval/<instanceId>`.

---

## 5. App Store Compliance Checklist

| Requirement | Guideline | Implementation |
| --- | --- | --- |
| In-app account deletion | 5.1.1(v) | `DeleteAccountView` → `DELETE /api/mobile/account` + Apple billing notice |
| Privacy Manifest | May 2024+ | `App/PrivacyInfo.xcprivacy` bundled in target resources |
| Sign in with Apple | 4.8 | Native `ClerkKit` Sign in with Apple + `com.apple.developer.applesignin` |
| Subscription disclosure | 3.1.2 | Localized StoreKit 2 prices, period, Restore Purchases, EULA & Privacy links |
| Server-side IAP verification | Security | StoreKit 2 JWS verified via `POST /api/mobile/iap/attach` |
| Encryption export compliance | Connect | `ITSAppUsesNonExemptEncryption = false` in `Info.plist` |

---

## 6. Verification & Shipping Gates

1. `cd dashboard && npx jest src/lib/push src/app/api/mobile src/app/api/internal/agent-notify` passes 100%.
2. `cd apps/ios/HivraIOS/Packages/HivraIOSCore && swift test` passes 100%.
3. `cd apps/ios/HivraIOS && xcodegen generate` produces a clean Xcode project.
4. `xcodebuild` builds cleanly for `generic/platform=iOS` and signed for Ash's paired iPhone 15 (`00008120-001243402632201E`) under team `9SB4XNH8C5`.
5. Installed and launched on the paired iPhone 15 via `xcrun devicectl` against Canary (`https://canary.hermesos.cloud`).
