import HivraIOSCore
import SwiftUI

struct SettingsView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(AppState.self) private var appState

    @State private var showPaywall = false
    @State private var showDeleteAccount = false

    var body: some View {
        @Bindable var state = appState

        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    EditorialHeader(
                        eyebrow: "Preferences",
                        title: "Settings"
                    )

                    // Account card
                    VStack(alignment: .leading, spacing: 6) {
                        EditorialEyebrow(text: "Account", accent: false)
                        Text(appState.auth.userDisplayName ?? "Signed in")
                            .font(.system(size: 17, weight: .semibold))
                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                        if let email = appState.auth.userEmail {
                            Text(email)
                                .font(.system(size: 13))
                                .foregroundStyle(HivraTheme.secondary(for: scheme))
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .hivraCard()

                    // Subscription card
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            VStack(alignment: .leading, spacing: 4) {
                                EditorialEyebrow(text: "Plan", accent: false)
                                Text(appState.billing?.displayPlanName ?? "Checking…")
                                    .font(.system(size: 18, weight: .semibold))
                                    .foregroundStyle(HivraTheme.foreground(for: scheme))
                            }
                            Spacer()
                            if let billing = appState.billing {
                                StatusPill(
                                    label: billing.canLaunchMobileSpecialist ? "Active" : "Inactive",
                                    tone: billing.canLaunchMobileSpecialist ? .online : .asleep
                                )
                            }
                        }

                        if appState.billing?.isAppleManagedSubscription == true {
                            Button("Manage in App Store") {
                                Task { await appState.storeKit.openManageSubscriptions() }
                            }
                            .buttonStyle(HivraSecondaryButtonStyle())
                        } else if appState.billing?.canLaunchMobileSpecialist != true {
                            Button("View Plans") {
                                showPaywall = true
                            }
                            .buttonStyle(HivraPrimaryButtonStyle())
                        } else {
                            Text("Your Hivra plan is active on this account.")
                                .font(.system(size: 13))
                                .foregroundStyle(HivraTheme.secondary(for: scheme))
                        }
                    }
                    .hivraCard()

                    // Appearance & Notifications
                    VStack(alignment: .leading, spacing: 14) {
                        EditorialEyebrow(text: "App", accent: false)

                        VStack(alignment: .leading, spacing: 8) {
                            Text("Appearance")
                                .font(.system(size: 14, weight: .medium))
                            Picker("Appearance", selection: $state.appearance) {
                                ForEach(HivraAppearanceMode.allCases) { mode in
                                    Text(mode.label).tag(mode)
                                }
                            }
                            .pickerStyle(.segmented)
                        }

                        Divider()

                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Push Notifications")
                                    .font(.system(size: 15, weight: .medium))
                                Text("Get notified when a specialist is ready or needs your OK.")
                                    .font(.system(size: 12))
                                    .foregroundStyle(HivraTheme.secondary(for: scheme))
                            }
                            Spacer()
                            if appState.push.authorizationStatus == .authorized {
                                StatusPill(label: "On", tone: .online)
                            } else if appState.push.authorizationStatus == .denied {
                                Button("Open Settings") {
                                    if let url = URL(string: UIApplication.openSettingsURLString) {
                                        UIApplication.shared.open(url)
                                    }
                                }
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(HivraTheme.crimson(for: scheme))
                            } else {
                                Button("Enable") {
                                    Task { _ = await appState.push.requestPermissionAndRegister() }
                                }
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(HivraTheme.crimson(for: scheme))
                            }
                        }

                        Divider()

                        Toggle(isOn: $state.powerUserMode) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Power-User Mode")
                                    .font(.system(size: 15, weight: .medium))
                                Text("Unlock the Fleet tab for all Hivra computers, agents, and technical tool details.")
                                    .font(.system(size: 12))
                                    .foregroundStyle(HivraTheme.secondary(for: scheme))
                            }
                        }
                        .tint(HivraTheme.crimson(for: scheme))
                    }
                    .hivraCard()

                    #if DEBUG
                    VStack(alignment: .leading, spacing: 10) {
                        EditorialEyebrow(text: "Developer")
                        Picker("Control plane", selection: $state.environment) {
                            ForEach(HivraEnvironment.allCases) { env in
                                Text(env.displayName).tag(env)
                            }
                        }
                        .pickerStyle(.segmented)
                        Text("Switching environments requires restarting the app so Clerk binds to the new key.")
                            .font(.system(size: 12))
                            .foregroundStyle(HivraTheme.muted(for: scheme))
                    }
                    .hivraCard()
                    #endif

                    // Legal & Account Actions
                    VStack(alignment: .leading, spacing: 12) {
                        Link(destination: HivraConstants.privacyPolicyURL) {
                            HStack {
                                Text("Privacy Policy")
                                Spacer()
                                Image(systemName: "arrow.up.right")
                                    .font(.system(size: 12))
                            }
                            .font(.system(size: 15))
                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                        }

                        Divider()

                        Link(destination: HivraConstants.appleStandardEULAURL) {
                            HStack {
                                Text("Terms of Use (Apple EULA)")
                                Spacer()
                                Image(systemName: "arrow.up.right")
                                    .font(.system(size: 12))
                            }
                            .font(.system(size: 15))
                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                        }
                    }
                    .hivraCard()

                    VStack(spacing: 10) {
                        Button("Sign Out") {
                            Task { await appState.signOut() }
                        }
                        .buttonStyle(HivraSecondaryButtonStyle())

                        Button("Delete Account") {
                            showDeleteAccount = true
                        }
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(HivraTheme.crimson(for: scheme))
                        .frame(maxWidth: .infinity, minHeight: 44)
                    }

                    Text(appVersionLabel)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(HivraTheme.muted(for: scheme))
                        .frame(maxWidth: .infinity)
                        .padding(.top, 4)
                }
                .padding(18)
            }
            .background(HivraTheme.background(for: scheme).ignoresSafeArea())
            .sheet(isPresented: $showPaywall) {
                PaywallView(specialistName: nil) {
                    Task { await appState.refreshBilling() }
                }
            }
            .sheet(isPresented: $showDeleteAccount) {
                DeleteAccountView()
            }
        }
    }

    private var appVersionLabel: String {
        let short = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "1.0.0"
        let build = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "1"
        return "Hivra \(short) (\(build))"
    }
}
