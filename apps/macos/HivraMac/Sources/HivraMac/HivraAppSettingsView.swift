import HivraMacCore
import SwiftUI

struct HivraAppSettingsView: View {
    @EnvironmentObject private var profileStore: HivraProfileStore
    @Environment(\.colorScheme) private var colorScheme
    @ObservedObject var runtime: HivraLocalRuntimeManager
    @ObservedObject var hostMode: HivraHostModeManager
    @AppStorage("hivra.mac.appearance") private var appearance = HivraAppearance.system.rawValue

    @State private var showingAddConnection = false
    @State private var showingLocalSetup = false
    @State private var showingRemoval = false
    @State private var removalCandidate: HivraConnectionProfile?
    @State private var showingForgetSignIn = false

    var body: some View {
        TabView {
            appearanceSettings
                .tabItem { Label("Appearance", systemImage: "circle.lefthalf.filled") }
            hostLanSettings
                .tabItem { Label("Host & LAN", systemImage: "wifi") }
            if profileStore.developerConnections {
                connectionSettings
                    .tabItem { Label("Connections", systemImage: "network") }
                localSettings
                    .tabItem { Label("Local Hivra", systemImage: "desktopcomputer") }
            }
        }
        .padding(16)
        .frame(minWidth: 600, idealWidth: 660, maxWidth: 800, minHeight: 490, idealHeight: 550, maxHeight: 760)
        .background { HivraWindowBackground(tintStrength: 0.84) }
        .preferredColorScheme(HivraAppearance(rawValue: appearance)?.colorScheme)
        .sheet(isPresented: $showingAddConnection) {
            HivraAddConnectionView()
                .environmentObject(profileStore)
        }
        .sheet(isPresented: $showingLocalSetup) {
            HivraLocalSetupView(runtime: runtime)
        }
        .alert("Remove connection?", isPresented: $showingRemoval, presenting: removalCandidate) { profile in
            Button("Remove \(profile.name)", role: .destructive) {
                profileStore.remove(profile)
                removalCandidate = nil
            }
            Button("Cancel", role: .cancel) { removalCandidate = nil }
        } message: { profile in
            Text("This removes \(profile.name) from this Mac’s connection list.\(profileStore.profiles.count == 1 ? " The built-in connections will then be restored." : "")")
        }
    }

    private var appearanceSettings: some View {
        Form {
            Section {
                Picker("Appearance", selection: $appearance) {
                    ForEach(HivraAppearance.allCases) { appearance in
                        Text(appearance.label).tag(appearance.rawValue)
                    }
                }
                .pickerStyle(.segmented)
            } header: {
                Text("Mac app")
            } footer: {
                Text("System follows your Mac’s appearance. This preference controls the native app interface.")
            }
            if profileStore.allowsDeveloperConnections {
                Section {
                    Toggle("Show developer connections", isOn: Binding(
                        get: { profileStore.developerConnections },
                        set: { profileStore.setDeveloperConnections($0) }
                    ))
                    .tint(HivraDesign.foreground(for: colorScheme))
                } header: {
                    Text("Advanced")
                } footer: {
                    Text("For self-hosting and testing: connect to Hivra running on this Mac or another address.")
                }
            }
        }
        .formStyle(.grouped)
        .scrollContentBackground(.hidden)
    }

    private var hostLanSettings: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                Text("Host Mode & Local Network")
                    .font(.headline)
                Text("Turn this Mac into an always-on Hivra Host with one click, or automatically find your other Hivra computers on the same Wi-Fi.")
                    .font(.caption)
                    .foregroundStyle(.secondary)

                HStack(spacing: 10) {
                    Button(hostMode.isHostModeEnabled ? "Stop Host Mode" : "Turn this Mac into a Hivra Host") {
                        hostMode.toggleHostMode()
                    }
                    .buttonStyle(HivraButtonStyle())

                    Button(hostMode.isScanning ? "Scanning…" : "Scan Wi-Fi") {
                        hostMode.scanLocalNetwork()
                    }
                    .disabled(hostMode.isScanning)
                    .buttonStyle(HivraButtonStyle())
                }

                Text(hostMode.statusMessage)
                    .font(.caption)
                    .foregroundStyle(.secondary)

                if let hub = hostMode.pairedHubUrl {
                    Text("Connected hub: \(hub)")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }

                DisclosureGroup("Customize Host Permissions") {
                    VStack(alignment: .leading, spacing: 8) {
                        Toggle("Keep awake with lid closed on AC power", isOn: $hostMode.lidClosedAwake)
                        Toggle("Allow full remote terminal & commands", isOn: $hostMode.settings.allowRemoteCommands)
                        Toggle("Allow secondary desktop screen view", isOn: $hostMode.settings.allowScreenStream)
                        Toggle("Let Hivra & coding agents run tasks here", isOn: $hostMode.settings.allowAgents)
                        Toggle("Auto-discover on local Wi-Fi", isOn: $hostMode.settings.lanDiscoverable)
                    }
                    .padding(.top, 6)
                }

                if !hostMode.discoveredHosts.isEmpty {
                    Divider()
                    Text("Nearby Hivra Computers (\(hostMode.discoveredHosts.count))")
                        .font(.subheadline.weight(.semibold))
                    ForEach(hostMode.discoveredHosts) { host in
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(host.name).font(.body.weight(.medium))
                                Text("\(host.platform)/\(host.arch) · \(host.address):\(host.daemonPort)")
                                    .font(.caption)
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            Text(host.pairingHint)
                                .font(.caption.monospaced())
                                .foregroundStyle(.secondary)
                        }
                        .padding(.vertical, 4)
                    }
                }
            }
            .padding(20)
            .onAppear {
                hostMode.scanLocalNetwork()
            }
        }
    }

    private var connectionSettings: some View {
        VStack(alignment: .leading, spacing: 14) {
            VStack(alignment: .leading, spacing: 6) {
                Text("Your workspaces")
                    .font(HivraDesign.display(20)).tracking(HivraDesign.displayTracking(20))
                    .accessibilityAddTraits(.isHeader)
                Text("Select a connection to make it the active workspace.")
                    .font(.system(size: 12.5))
                    .foregroundStyle(HivraDesign.secondaryText(for: colorScheme))
            }

            List(selection: selectedConnection) {
                ForEach(profileStore.profiles) { profile in
                    HStack(spacing: 12) {
                        Image(systemName: iconName(for: profile.kind))
                            .font(.system(size: 14))
                            .foregroundStyle(HivraDesign.secondaryText(for: colorScheme))
                            .frame(width: 30, height: 30)
                            .background(HivraDesign.fill(.two, for: colorScheme), in: RoundedRectangle(cornerRadius: HivraDesign.Radius.card, style: .continuous))
                            .accessibilityHidden(true)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(profile.name)
                                .font(.system(size: 13, weight: .medium))
                                .lineLimit(1)
                                .help(profile.name)
                            Text(displayAddress(for: profile))
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(HivraDesign.secondaryText(for: colorScheme))
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                        Spacer(minLength: 8)
                        if profileStore.selectedProfile?.id == profile.id {
                            Text("Active")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(HivraDesign.secondaryText(for: colorScheme))
                                .padding(.horizontal, 8).frame(height: 20)
                                .background(HivraDesign.fill(.two, for: colorScheme), in: Capsule())
                        }
                        Button {
                            removalCandidate = profile
                            showingRemoval = true
                        } label: {
                            Image(systemName: "minus.circle")
                                .frame(width: 28, height: 28)
                                .contentShape(Rectangle())
                        }
                        .buttonStyle(.borderless)
                        .foregroundStyle(.secondary)
                        .help("Remove \(profile.name)")
                        .accessibilityLabel("Remove \(profile.name)")
                    }
                    .padding(.vertical, 8)
                    .tag(profile.id)
                    .accessibilityElement(children: .contain)
                    .accessibilityLabel(profile.name)
                    .accessibilityValue("\(displayAddress(for: profile))\(profileStore.selectedProfile?.id == profile.id ? ", active workspace" : "")")
                    .accessibilityHint("Select to use this workspace")
                }
            }
            .listStyle(.inset)
            .scrollContentBackground(.hidden)
            .hivraCard(cornerRadius: HivraDesign.Radius.panel)
            .clipShape(RoundedRectangle(cornerRadius: HivraDesign.Radius.panel, style: .continuous))
            .accessibilityLabel("Saved workspace connections")

            HStack {
                Button {
                    showingAddConnection = true
                } label: {
                    Label("Add connection", systemImage: "plus")
                }
                .buttonStyle(HivraButtonStyle())
                Spacer()
                Text("\(profileStore.profiles.count) saved")
                    .font(.system(size: 11.5))
                    .foregroundStyle(HivraDesign.mutedText(for: colorScheme))
            }
        }
        .padding(20)
    }

    private var localSettings: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                HivraLocalControlPanel(runtime: runtime) {
                    showingLocalSetup = true
                }

                VStack(alignment: .leading, spacing: 8) {
                    HivraLabel("Local data")
                    Text(runtime.stateDirectoryURL.path)
                        .font(.system(size: 12, design: .monospaced))
                        .textSelection(.enabled)
                        .fixedSize(horizontal: false, vertical: true)
                }

                if runtime.hasSavedCredentials {
                    Rectangle().fill(HivraDesign.stroke(.subtle, for: colorScheme)).frame(height: 1)
                    HStack(alignment: .top, spacing: 16) {
                        VStack(alignment: .leading, spacing: 5) {
                            Text("Saved local sign-in")
                                .font(.system(size: 13, weight: .medium))
                            Text("The operator credentials are saved in macOS Keychain for automatic sign-in.")
                                .font(.system(size: 12))
                                .foregroundStyle(.secondary)
                                .fixedSize(horizontal: false, vertical: true)
                        }
                        Spacer(minLength: 0)
                        Button("Forget sign-in") { showingForgetSignIn = true }
                            .buttonStyle(HivraButtonStyle())
                            .alert("Forget saved local sign-in?", isPresented: $showingForgetSignIn) {
                                Button("Forget sign-in", role: .destructive, action: runtime.forgetSavedCredentials)
                                Button("Cancel", role: .cancel) {}
                            } message: {
                                Text("You will need to enter your local operator credentials the next time you sign in.")
                            }
                    }
                }
            }
            .padding(20)
        }
    }

    private var selectedConnection: Binding<HivraConnectionProfile.ID?> {
        Binding(
            get: { profileStore.selectedProfile?.id },
            set: { id in
                if let profile = profileStore.profiles.first(where: { $0.id == id }) {
                    profileStore.select(profile)
                }
            }
        )
    }

    private func displayAddress(for profile: HivraConnectionProfile) -> String {
        let host = profile.url.host ?? "Unknown host"
        let port = profile.url.port.map { ":\($0)" } ?? ""
        return "\(host)\(port)\(profile.url.path)"
    }

    private func iconName(for kind: HivraConnectionKind) -> String {
        switch kind {
        case .local: "desktopcomputer"
        case .hivraCloud: "cloud"
        case .custom: "server.rack"
        }
    }
}
