import HivraIOSCore
import SwiftUI

struct PowerLaunchView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss
    @Environment(AppState.self) private var appState

    let onLaunchedAgent: (HivraComputerAgent) -> Void

    enum LaunchLane: String, CaseIterable, Identifiable {
        case computer = "Computer / Agent"
        case specialist = "Hermes Specialist"
        var id: String { rawValue }
    }

    struct RuntimeOption: Identifiable, Hashable {
        let id: String
        let title: String
        let subtitle: String
        let type: String
        let computerProfile: String?
        let defaultCPU: Double
        let defaultRAM: Int
        let supportsBrowser: Bool
    }

    static let runtimeOptions: [RuntimeOption] = [
        RuntimeOption(
            id: "ubuntu-desktop",
            title: "Ubuntu Desktop",
            subtitle: "Isolated Linux desktop VM with files, browser, and terminal.",
            type: "linux-desktop",
            computerProfile: "ubuntu-desktop",
            defaultCPU: 2.0,
            defaultRAM: 4,
            supportsBrowser: false
        ),
        RuntimeOption(
            id: "claude-code",
            title: "Claude Code",
            subtitle: "Anthropic coding agent with optional self-hosted browser.",
            type: "claude-code",
            computerProfile: nil,
            defaultCPU: 2.0,
            defaultRAM: 4,
            supportsBrowser: true
        ),
        RuntimeOption(
            id: "codex",
            title: "Codex",
            subtitle: "OpenAI coding agent with browser automation.",
            type: "codex",
            computerProfile: nil,
            defaultCPU: 2.0,
            defaultRAM: 4,
            supportsBrowser: true
        ),
        RuntimeOption(
            id: "openclaw",
            title: "OpenClaw",
            subtitle: "Autonomous agent workspace on Hivra Cloud.",
            type: "openclaw",
            computerProfile: nil,
            defaultCPU: 1.0,
            defaultRAM: 2,
            supportsBrowser: false
        ),
        RuntimeOption(
            id: "aeon",
            title: "Aeon",
            subtitle: "Lightweight GitHub-hosted autonomous agent dashboard.",
            type: "aeon",
            computerProfile: nil,
            defaultCPU: 0.5,
            defaultRAM: 1,
            supportsBrowser: false
        ),
        RuntimeOption(
            id: "agent-zero",
            title: "Agent Zero",
            subtitle: "General-purpose multi-tool autonomous agent.",
            type: "agent-zero",
            computerProfile: nil,
            defaultCPU: 2.0,
            defaultRAM: 4,
            supportsBrowser: false
        ),
    ]

    @State private var lane: LaunchLane = .computer
    @State private var selectedRuntime: RuntimeOption = runtimeOptions[0]
    @State private var nameDraft = ""
    @State private var cpuDraft: Double = 2.0
    @State private var ramDraft: Int = 4
    @State private var browserEnabled = false
    @State private var isLaunching = false
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                Picker("Launch Type", selection: $lane) {
                    ForEach(LaunchLane.allCases) { item in
                        Text(item.rawValue).tag(item)
                    }
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 18)
                .padding(.top, 12)
                .padding(.bottom, 8)

                if lane == .specialist {
                    OnboardingWizardView(isModal: false) { instance, prompt in
                        appState.pendingInitialPrompt = prompt
                        appState.pendingChatDestination = instance
                        appState.selectedTab = .team
                        dismiss()
                    }
                } else {
                    computerLaunchForm
                }
            }
            .background(HivraTheme.background(for: scheme).ignoresSafeArea())
            .navigationTitle("Launch")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Close") { dismiss() }
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                }
            }
        }
    }

    private var computerLaunchForm: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                EditorialHeader(
                    eyebrow: "Power-user launch",
                    title: "New Hivra computer",
                    subtitle: "Provision a dedicated VM or agent runtime on Hivra Cloud natively."
                )

                if let errorMessage {
                    ErrorBanner(message: errorMessage) { self.errorMessage = nil }
                }

                VStack(alignment: .leading, spacing: 10) {
                    EditorialEyebrow(text: "Runtime", accent: false)
                    ForEach(Self.runtimeOptions) { option in
                        let isSelected = option.id == selectedRuntime.id
                        Button {
                            HivraHaptics.light()
                            selectedRuntime = option
                            cpuDraft = option.defaultCPU
                            ramDraft = option.defaultRAM
                            browserEnabled = option.supportsBrowser
                            if nameDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                nameDraft = option.title
                            }
                        } label: {
                            HStack(alignment: .top, spacing: 10) {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(option.title)
                                        .font(.system(size: 16, weight: .semibold))
                                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                                    Text(option.subtitle)
                                        .font(.system(size: 13))
                                        .foregroundStyle(HivraTheme.secondary(for: scheme))
                                        .multilineTextAlignment(.leading)
                                }
                                Spacer()
                                Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                    .foregroundStyle(isSelected ? HivraTheme.crimson(for: scheme) : HivraTheme.muted(for: scheme))
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .hivraCard(padding: 12, highlighted: isSelected)
                        }
                        .buttonStyle(.plain)
                    }
                }

                VStack(alignment: .leading, spacing: 12) {
                    EditorialEyebrow(text: "Configuration", accent: false)

                    TextField(selectedRuntime.title, text: $nameDraft)
                        .font(.system(size: 16))
                        .padding(12)
                        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(HivraTheme.surface(for: scheme)))
                        .overlay(RoundedRectangle(cornerRadius: 10, style: .continuous).stroke(HivraTheme.border(for: scheme), lineWidth: 1))

                    Stepper(value: $cpuDraft, in: 0.5 ... 8.0, step: 0.5) {
                        HStack {
                            Text("vCPU")
                                .font(.system(size: 14, weight: .medium))
                            Spacer()
                            Text(formatCPU(cpuDraft))
                                .font(.system(size: 14, weight: .semibold, design: .monospaced))
                        }
                    }

                    Stepper(value: $ramDraft, in: 1 ... 24, step: 1) {
                        HStack {
                            Text("Memory")
                                .font(.system(size: 14, weight: .medium))
                            Spacer()
                            Text("\(ramDraft) GB")
                                .font(.system(size: 14, weight: .semibold, design: .monospaced))
                        }
                    }

                    if selectedRuntime.supportsBrowser {
                        Toggle("Enable Browser Automation", isOn: $browserEnabled)
                            .font(.system(size: 14, weight: .medium))
                            .tint(HivraTheme.crimson(for: scheme))
                    }
                }
                .hivraCard(padding: 16)

                Button {
                    Task { await launchComputer() }
                } label: {
                    if isLaunching {
                        ProgressView().tint(.white)
                    } else {
                        Text("Launch \(selectedRuntime.title)")
                    }
                }
                .buttonStyle(HivraAccentButtonStyle())
                .disabled(isLaunching)
            }
            .padding(18)
        }
    }

    private func launchComputer() async {
        isLaunching = true
        errorMessage = nil
        defer { isLaunching = false }

        let chosenName = nameDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        let finalName = chosenName.isEmpty ? selectedRuntime.title : chosenName

        do {
            let created = try await appState.apiClient.launchHivraAgent(
                HivraAgentLaunchRequest(
                    type: selectedRuntime.type,
                    name: finalName,
                    computerProfile: selectedRuntime.computerProfile,
                    cpu: cpuDraft,
                    ram: ramDraft,
                    browser: selectedRuntime.supportsBrowser && browserEnabled
                )
            )
            HivraHaptics.success()
            await appState.refreshHivraAgents()
            onLaunchedAgent(created)
            dismiss()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func formatCPU(_ value: Double) -> String {
        value.truncatingRemainder(dividingBy: 1) == 0 ? String(Int(value)) : String(format: "%.1f", value)
    }
}
