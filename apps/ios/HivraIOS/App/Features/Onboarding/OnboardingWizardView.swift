import HivraIOSCore
import SwiftUI

struct OnboardingWizardView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss
    @Environment(AppState.self) private var appState

    let isModal: Bool
    let onLaunched: (AgentInstanceSummary, String?) -> Void

    @State private var step = 1
    @State private var selectedPersona: MobilePersona?
    @State private var agentName = ""
    @State private var customEmoji = "🤖"
    @State private var customExpertise = ""
    @State private var whoYouAre = ""
    @State private var workingOn = ""
    @State private var firstTask = ""

    @State private var isLaunching = false
    @State private var errorMessage: String?
    @State private var showPaywall = false
    @State private var provisioningLaunch: MobileLaunchResponse?

    var body: some View {
        NavigationStack {
            Group {
                if let launch = provisioningLaunch {
                    ProvisioningProgressView(
                        instanceID: launch.instance.id,
                        agentName: launch.agent.name,
                        emoji: launch.agent.emoji ?? selectedPersona?.emoji ?? "✨",
                        firstTask: firstTask.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : firstTask,
                        pollIntervalMs: launch.polling.retryAfterMs,
                        onBack: { provisioningLaunch = nil }
                    ) { readyInstance in
                        onLaunched(readyInstance, firstTask.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : firstTask)
                        if isModal { dismiss() }
                    }
                } else if step == 1 {
                    pickPersonaStep
                } else {
                    personalizeStep
                }
            }
            .background(HivraTheme.background(for: scheme).ignoresSafeArea())
            .toolbar {
                if isModal && provisioningLaunch == nil {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Cancel") { dismiss() }
                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                    }
                }
                if step == 2 && provisioningLaunch == nil {
                    ToolbarItem(placement: .topBarLeading) {
                        Button("Back") {
                            withAnimation { step = 1 }
                        }
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                    }
                }
            }
            .sheet(isPresented: $showPaywall) {
                PaywallView(specialistName: agentName.isEmpty ? selectedPersona?.displayName : agentName) {
                    Task { await submitLaunch() }
                }
            }
            .task {
                if appState.personas.isEmpty {
                    await appState.loadPersonas()
                }
            }
        }
    }

    private var pickPersonaStep: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                EditorialHeader(
                    eyebrow: "Step 1 of 2",
                    title: "Who should join your team?",
                    subtitle: "Pick a specialist to start with. They run in their own private workspace and stay available whenever you message them."
                )

                if let errorMessage {
                    ErrorBanner(message: errorMessage) { self.errorMessage = nil }
                }

                if appState.personas.isEmpty {
                    VStack(alignment: .leading, spacing: 10) {
                        if let loadErr = appState.personasLoadError {
                            ErrorBanner(message: loadErr)
                            Button("Retry") {
                                Task { await appState.loadPersonas() }
                            }
                            .buttonStyle(HivraSecondaryButtonStyle())
                        } else {
                            HStack(spacing: 10) {
                                ProgressView()
                                Text("Loading specialists…")
                                    .font(.system(size: 14))
                                    .foregroundStyle(HivraTheme.secondary(for: scheme))
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .hivraCard()
                } else {
                    VStack(spacing: 12) {
                        ForEach(appState.personas) { persona in
                            Button {
                                HivraHaptics.light()
                                selectedPersona = persona
                                agentName = persona.isCustom ? "" : persona.displayName
                                firstTask = persona.suggestedFirstTasks.first ?? ""
                                withAnimation(.easeInOut(duration: 0.2)) {
                                    step = 2
                                }
                            } label: {
                                HStack(alignment: .top, spacing: 14) {
                                    Text(persona.emoji)
                                        .font(.system(size: 30))
                                        .frame(width: 44, height: 44)
                                        .background(
                                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                                .fill(HivraTheme.surface(for: scheme))
                                        )
                                    VStack(alignment: .leading, spacing: 4) {
                                        HStack(spacing: 8) {
                                            Text(persona.displayName)
                                                .font(.system(size: 17, weight: .semibold))
                                                .foregroundStyle(HivraTheme.foreground(for: scheme))
                                            Text(persona.role.uppercased())
                                                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                                .tracking(1)
                                                .foregroundStyle(HivraTheme.crimson(for: scheme))
                                        }
                                        Text(persona.pitch)
                                            .font(.system(size: 14))
                                            .foregroundStyle(HivraTheme.secondary(for: scheme))
                                            .multilineTextAlignment(.leading)
                                    }
                                    Spacer(minLength: 4)
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 13, weight: .semibold))
                                        .foregroundStyle(HivraTheme.muted(for: scheme))
                                        .padding(.top, 4)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .hivraCard(padding: 14)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(20)
        }
    }

    private var personalizeStep: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 18) {
                if let persona = selectedPersona {
                    EditorialHeader(
                        eyebrow: "Step 2 of 2",
                        title: persona.isCustom ? "Build your specialist" : "Make \(persona.displayName) yours",
                        subtitle: "Give them a name and pick their first task. You can change any of this later."
                    )

                    if let errorMessage {
                        ErrorBanner(message: errorMessage) { self.errorMessage = nil }
                    }

                    VStack(alignment: .leading, spacing: 14) {
                        labeledField("Name", placeholder: persona.isCustom ? "e.g. Aria" : persona.displayName, text: $agentName)

                        if persona.isCustom {
                            labeledField("What should they specialize in?", placeholder: "e.g. Organizing client projects and drafting updates", text: $customExpertise, axis: .vertical)
                        }

                        labeledField("About you (optional)", placeholder: "e.g. Indie founder, designer, busy parent", text: $whoYouAre)
                        labeledField("What you're working on (optional)", placeholder: "e.g. Launching a new product this month", text: $workingOn)
                    }
                    .hivraCard()

                    if !persona.suggestedFirstTasks.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            EditorialEyebrow(text: "First task")
                            ForEach(persona.suggestedFirstTasks, id: \.self) { suggestion in
                                let selected = firstTask == suggestion
                                Button {
                                    HivraHaptics.light()
                                    firstTask = suggestion
                                } label: {
                                    HStack(spacing: 10) {
                                        Text(suggestion)
                                            .font(.system(size: 14))
                                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                                            .multilineTextAlignment(.leading)
                                        Spacer()
                                        Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                            .foregroundStyle(selected ? HivraTheme.crimson(for: scheme) : HivraTheme.muted(for: scheme))
                                    }
                                    .padding(12)
                                    .background(
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .fill(HivraTheme.elevated(for: scheme))
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                                            .stroke(selected ? HivraTheme.crimson(for: scheme) : HivraTheme.border(for: scheme), lineWidth: 1)
                                    )
                                }
                                .buttonStyle(.plain)
                            }

                            TextField("Or write your own first task…", text: $firstTask, axis: .vertical)
                                .lineLimit(2 ... 4)
                                .font(.system(size: 14))
                                .padding(12)
                                .background(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .fill(HivraTheme.elevated(for: scheme))
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                        .stroke(HivraTheme.border(for: scheme), lineWidth: 1)
                                )
                        }
                    }

                    Button {
                        Task { await handleLaunchTap() }
                    } label: {
                        if isLaunching {
                            ProgressView().tint(.white)
                        } else {
                            Text("Launch \(agentName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "Specialist" : agentName)")
                        }
                    }
                    .buttonStyle(HivraAccentButtonStyle())
                    .disabled(agentName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isLaunching)
                    .padding(.top, 4)
                }
            }
            .padding(20)
        }
    }

    private func labeledField(_ label: String, placeholder: String, text: Binding<String>, axis: Axis = .horizontal) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label)
                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                .foregroundStyle(HivraTheme.secondary(for: scheme))
            TextField(placeholder, text: text, axis: axis)
                .font(.system(size: 15))
                .padding(12)
                .background(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .fill(HivraTheme.surface(for: scheme))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                        .stroke(HivraTheme.border(for: scheme), lineWidth: 1)
                )
        }
    }

    private func handleLaunchTap() async {
        guard !isLaunching else { return }
        isLaunching = true
        errorMessage = nil
        let refreshed = await appState.refreshBilling()
        if !refreshed && appState.billing == nil {
            // Fall through to /api/mobile/launch so server verifies entitlement rather than misrouting paid users to Paywall.
            await submitLaunch(alreadyLocked: true)
            return
        }
        if appState.billing?.canLaunchMobileSpecialist == true {
            await submitLaunch(alreadyLocked: true)
        } else {
            isLaunching = false
            showPaywall = true
        }
    }

    private func submitLaunch(alreadyLocked: Bool = false) async {
        if !alreadyLocked {
            guard !isLaunching else { return }
            isLaunching = true
        }
        defer { isLaunching = false }
        guard let persona = selectedPersona else { return }
        let trimmedName = agentName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedName.isEmpty else { return }
        errorMessage = nil

        let payload: MobileLaunchRequest
        if persona.isCustom {
            payload = MobileLaunchRequest(
                personaId: nil,
                custom: CustomPersonaInput(
                    name: trimmedName,
                    emoji: customEmoji,
                    expertise: customExpertise.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : customExpertise
                ),
                agentName: trimmedName,
                goal: persona.goal,
                whoYouAre: whoYouAre.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : whoYouAre,
                workingOn: workingOn.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : workingOn,
                firstTask: firstTask.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : firstTask
            )
        } else {
            payload = MobileLaunchRequest(
                personaId: persona.id,
                custom: nil,
                agentName: trimmedName,
                goal: persona.goal,
                whoYouAre: whoYouAre.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : whoYouAre,
                workingOn: workingOn.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : workingOn,
                firstTask: firstTask.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : firstTask
            )
        }

        do {
            let response = try await appState.apiClient.launchMobileSpecialist(payload)
            HivraHaptics.success()
            provisioningLaunch = response
        } catch let error as HivraAPIError {
            if case .subscriptionRequired = error {
                showPaywall = true
            } else {
                errorMessage = error.localizedDescription
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
