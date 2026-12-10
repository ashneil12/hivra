import HivraIOSCore
import SwiftUI
import UIKit

@Observable
@MainActor
final class ChatViewModel {
    enum ConnectionState: Equatable {
        case loadingCredentials
        case warming(message: String, retrySeconds: Int)
        case asleep(message: String)
        case connecting
        case connected
        case disconnected(String)
    }

    let instance: AgentInstanceSummary
    let initialPrompt: String?

    var connectionState: ConnectionState = .loadingCredentials
    var messages: [ChatMessage] = []
    var sessions: [ChatSessionSummary] = []
    var sessionTitle: String?
    var statusLine: String?
    var activeApproval: ApprovalPrompt?
    var activeClarify: ClarifyPrompt?
    var isStreaming = false
    var isSubmittingApproval = false
    var isWaking = false
    var errorMessage: String?

    private let apiClient: HivraAPIClient
    private let socket = HivraGatewaySocket()
    private var streamTask: Task<Void, Never>?
    private var retryTask: Task<Void, Never>?
    private var didSendInitialPrompt = false
    private var isBackgrounded = false
    private var isStopped = false
    private var consecutiveReconnectAttempts = 0

    init(instance: AgentInstanceSummary, apiClient: HivraAPIClient, initialPrompt: String? = nil) {
        self.instance = instance
        self.apiClient = apiClient
        self.initialPrompt = initialPrompt
    }

    func start() async {
        isStopped = false
        isBackgrounded = false
        consecutiveReconnectAttempts = 0
        await connectToSpecialist()
    }

    func stop() async {
        isStopped = true
        retryTask?.cancel()
        retryTask = nil
        streamTask?.cancel()
        streamTask = nil
        await socket.disconnect()
    }

    func handleScenePhaseChange(_ phase: ScenePhase) async {
        switch phase {
        case .background:
            // Proactively close before iOS kills the socket (-1005) so we never flash a stale error banner.
            isBackgrounded = true
            retryTask?.cancel()
            retryTask = nil
            streamTask?.cancel()
            streamTask = nil
            await socket.disconnect()
        case .active:
            if isBackgrounded {
                isBackgrounded = false
                errorMessage = nil
                connectionState = .connecting
                await connectToSpecialist()
            }
        case .inactive:
            break
        @unknown default:
            break
        }
    }

    func wakeSpecialist() async {
        guard !isWaking else { return }
        isWaking = true
        errorMessage = nil
        defer { isWaking = false }

        do {
            try await apiClient.performInstanceAction(instanceID: instance.id, action: "start")
            connectionState = .warming(message: "Waking \(instance.name) up…", retrySeconds: 4)
            scheduleRetry(afterMs: 4000)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func connectToSpecialist() async {
        retryTask?.cancel()
        retryTask = nil
        streamTask?.cancel()
        streamTask = nil
        await socket.disconnect()
        guard !isStopped && !isBackgrounded && !Task.isCancelled else { return }
        errorMessage = nil
        connectionState = .loadingCredentials

        do {
            let result = try await apiClient.fetchMobileChatCredentials(instanceID: instance.id)
            guard !isStopped && !isBackgrounded && !Task.isCancelled else { return }
            switch result {
            case .ready(let creds):
                connectionState = .connecting
                let events = await socket.connect(credentials: creds)
                streamTask = Task { [weak self] in
                    for await event in events {
                        guard let self else { break }
                        await self.handle(event: event)
                    }
                }
            case .pending(let pending):
                let secs = max(2, Int(ceil(Double(pending.retryAfterMs) / 1000.0)))
                connectionState = .warming(message: pending.message, retrySeconds: secs)
                scheduleRetry(afterMs: pending.retryAfterMs)
            case .notRunning(_, let message):
                connectionState = .asleep(message: message)
            }
        } catch {
            guard !isStopped && !isBackgrounded && !Task.isCancelled else { return }
            connectionState = .disconnected(error.localizedDescription)
        }
    }

    @discardableResult
    func sendMessage(_ rawText: String) async -> Bool {
        let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        errorMessage = nil
        HivraHaptics.light()

        let userMsg = ChatMessage(role: .user, text: trimmed)
        messages.append(userMsg)
        isStreaming = true
        messages.append(ChatMessage(role: .assistant, text: "", isStreaming: true))

        do {
            try await socket.sendPrompt(trimmed)
            return true
        } catch {
            isStreaming = false
            if let last = messages.last, last.role == .assistant, last.text.isEmpty {
                messages.removeLast()
            }
            if let last = messages.last, last.id == userMsg.id {
                messages.removeLast()
            }
            errorMessage = error.localizedDescription
            return false
        }
    }

    func stopGeneration() async {
        await socket.interruptActiveSession()
        isStreaming = false
        finalizeStreamingBubble()
    }

    func loadSessions() async {
        if let list = try? await socket.listSessions() {
            sessions = list
        }
    }

    func startNewSession() async {
        errorMessage = nil
        do {
            try await socket.createSession()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func selectSession(_ session: ChatSessionSummary) async {
        errorMessage = nil
        do {
            try await socket.resumeSession(sessionID: session.id)
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func respondToApproval(_ choice: ApprovalChoice) async {
        guard let prompt = activeApproval else { return }
        isSubmittingApproval = true
        defer { isSubmittingApproval = false }
        do {
            try await socket.respondToApproval(prompt: prompt, choice: choice)
            activeApproval = nil
            HivraHaptics.success()
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    func respondToClarify(answers: [String: String], cancelled: Bool) async {
        guard let prompt = activeClarify else { return }
        do {
            try await socket.respondToClarify(prompt: prompt, answers: answers, cancelled: cancelled)
            activeClarify = nil
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    // MARK: - Event Handling

    private func handle(event: GatewayEvent) async {
        switch event {
        case .connected:
            connectionState = .connecting

        case .gatewayReady:
            consecutiveReconnectAttempts = 0
            connectionState = .connected
            do {
                try await socket.openOrResumeMostRecentSession()
            } catch {
                errorMessage = error.localizedDescription
            }
            await socket.registerCapabilities()

        case .sessionReady(let sessionID, let restored, let isBusy):
            self.messages = restored
            self.isStreaming = isBusy
            self.statusLine = nil
            if let approval = self.activeApproval, !approval.sessionID.isEmpty, approval.sessionID != sessionID {
                self.activeApproval = nil
            }
            if let clarify = self.activeClarify, !clarify.sessionID.isEmpty, clarify.sessionID != sessionID {
                self.activeClarify = nil
            }
            if !didSendInitialPrompt, let initialPrompt, !initialPrompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, restored.isEmpty {
                didSendInitialPrompt = true
                _ = await sendMessage(initialPrompt)
            }

        case .sessionsListed(let list):
            self.sessions = list

        case .messageStart:
            isStreaming = true
            ensureStreamingAssistantBubble()

        case .messageDelta(let delta):
            isStreaming = true
            ensureStreamingAssistantBubble()
            if !messages.isEmpty {
                messages[messages.count - 1].text += delta
            }

        case .reasoningDelta(let delta):
            ensureStreamingAssistantBubble()
            if !messages.isEmpty {
                messages[messages.count - 1].reasoning = (messages[messages.count - 1].reasoning ?? "") + delta
            }

        case .messageComplete(let text, let reasoning, let warning, _):
            isStreaming = false
            statusLine = nil
            ensureStreamingAssistantBubble()
            if !messages.isEmpty {
                if let text, !text.isEmpty, messages[messages.count - 1].text.isEmpty {
                    messages[messages.count - 1].text = text
                }
                if let reasoning, !reasoning.isEmpty, messages[messages.count - 1].reasoning == nil {
                    messages[messages.count - 1].reasoning = reasoning
                }
                messages[messages.count - 1].warning = warning
                messages[messages.count - 1].isStreaming = false
            }

        case .toolStart(let tool):
            ensureStreamingAssistantBubble()
            if !messages.isEmpty {
                messages[messages.count - 1].tools.append(tool)
            }

        case .toolComplete(let toolID, _, let summary, let duration):
            if !messages.isEmpty,
               let idx = messages[messages.count - 1].tools.firstIndex(where: { $0.id == toolID }) {
                messages[messages.count - 1].tools[idx].isRunning = false
                messages[messages.count - 1].tools[idx].summary = summary
                messages[messages.count - 1].tools[idx].durationSeconds = duration
            }

        case .statusUpdate(let line):
            statusLine = line

        case .sessionTitleUpdated(let title):
            sessionTitle = title

        case .approvalRequest(let prompt):
            activeApproval = prompt
            HivraHaptics.warning()

        case .approvalCancelled(let reqID):
            if reqID == nil || activeApproval?.requestID == reqID {
                activeApproval = nil
            }

        case .clarifyRequest(let prompt):
            activeClarify = prompt
            HivraHaptics.light()

        case .error(let msg):
            isStreaming = false
            finalizeStreamingBubble()
            errorMessage = msg

        case .disconnected(let reason):
            isStreaming = false
            finalizeStreamingBubble()
            guard !isBackgrounded && !isStopped else { return }
            connectionState = .disconnected(reason ?? "Connection lost.")
            consecutiveReconnectAttempts += 1
            if consecutiveReconnectAttempts <= 5 {
                let backoffMs = min(30_000, 3000 * (1 << min(consecutiveReconnectAttempts - 1, 3)))
                scheduleRetry(afterMs: backoffMs)
            }
        }
    }

    private func ensureStreamingAssistantBubble() {
        if let last = messages.last, last.role == .assistant, last.isStreaming {
            return
        }
        messages.append(ChatMessage(role: .assistant, text: "", isStreaming: true))
    }

    private func finalizeStreamingBubble() {
        if !messages.isEmpty, messages[messages.count - 1].role == .assistant {
            messages[messages.count - 1].isStreaming = false
        }
    }

    private func scheduleRetry(afterMs: Int) {
        retryTask?.cancel()
        let clamped = LaunchPollingPolicy.clampedPollIntervalSeconds(retryAfterMs: afterMs)
        retryTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(clamped))
            guard !Task.isCancelled else { return }
            await self?.connectToSpecialist()
        }
    }
}

struct ChatView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.scenePhase) private var scenePhase
    @Environment(AppState.self) private var appState

    @State private var viewModel: ChatViewModel
    @State private var draft = ""
    @State private var showSessionsSheet = false

    init(instance: AgentInstanceSummary, apiClient: HivraAPIClient, initialPrompt: String? = nil) {
        _viewModel = State(initialValue: ChatViewModel(instance: instance, apiClient: apiClient, initialPrompt: initialPrompt))
    }

    var body: some View {
        VStack(spacing: 0) {
            connectionBanner

            ScrollViewReader { proxy in
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 14) {
                        if let error = viewModel.errorMessage {
                            ErrorBanner(message: error) {
                                viewModel.errorMessage = nil
                            }
                        }

                        if viewModel.messages.isEmpty && viewModel.connectionState == .connected {
                            emptyConversationCard
                        }

                        ForEach(viewModel.messages) { message in
                            MessageBubbleView(
                                message: message,
                                showTechnicalToolDetails: appState.powerUserMode
                            )
                            .id(message.id)
                        }

                        if let approval = viewModel.activeApproval {
                            ApprovalCardView(
                                prompt: approval,
                                isSubmitting: viewModel.isSubmittingApproval
                            ) { choice in
                                Task { await viewModel.respondToApproval(choice) }
                            }
                            .id("active-approval")
                        }

                        if let clarify = viewModel.activeClarify {
                            ClarifyCardView(
                                prompt: clarify,
                                onSubmit: { answers in
                                    Task { await viewModel.respondToClarify(answers: answers, cancelled: false) }
                                },
                                onCancel: {
                                    Task { await viewModel.respondToClarify(answers: [:], cancelled: true) }
                                }
                            )
                            .id("active-clarify-\(clarify.id)")
                        }

                        Color.clear.frame(height: 8).id("bottom-anchor")
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 14)
                    .padding(.bottom, 12)
                }
                .scrollDismissesKeyboard(.interactively)
                .onChange(of: viewModel.messages.count) {
                    withAnimation(.easeOut(duration: 0.2)) {
                        proxy.scrollTo("bottom-anchor", anchor: .bottom)
                    }
                }
                .onChange(of: viewModel.messages.last?.text) {
                    proxy.scrollTo("bottom-anchor", anchor: .bottom)
                }
            }

            composerBar
        }
        .background(HivraTheme.background(for: scheme).ignoresSafeArea())
        .navigationTitle(viewModel.instance.name)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    showSessionsSheet = true
                    Task { await viewModel.loadSessions() }
                } label: {
                    Image(systemName: "clock.arrow.circlepath")
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                }
                .accessibilityLabel("Conversations")
            }
        }
        .sheet(isPresented: $showSessionsSheet) {
            SessionHistorySheet(
                sessions: viewModel.sessions,
                onNewChat: {
                    showSessionsSheet = false
                    Task { await viewModel.startNewSession() }
                },
                onSelect: { session in
                    showSessionsSheet = false
                    Task { await viewModel.selectSession(session) }
                }
            )
            .presentationDetents([.medium, .large])
        }
        .task {
            await viewModel.start()
        }
        .onChange(of: scenePhase) { _, newPhase in
            Task { await viewModel.handleScenePhaseChange(newPhase) }
        }
        .onDisappear {
            Task { await viewModel.stop() }
        }
    }

    @ViewBuilder
    private var connectionBanner: some View {
        switch viewModel.connectionState {
        case .connected:
            if let statusLine = viewModel.statusLine, !statusLine.isEmpty {
                HStack(spacing: 8) {
                    ProgressView().scaleEffect(0.75)
                    Text(statusLine)
                        .font(.system(size: 12))
                        .foregroundStyle(HivraTheme.secondary(for: scheme))
                    Spacer()
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(HivraTheme.surface(for: scheme))
            }
        case .loadingCredentials, .connecting:
            HStack(spacing: 8) {
                ProgressView().scaleEffect(0.8)
                Text("Connecting to \(viewModel.instance.name)…")
                    .font(.system(size: 13))
                    .foregroundStyle(HivraTheme.secondary(for: scheme))
                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(HivraTheme.surface(for: scheme))

        case .warming(let message, _):
            HStack(spacing: 10) {
                ProgressView().scaleEffect(0.8)
                Text(message)
                    .font(.system(size: 13))
                    .foregroundStyle(HivraTheme.foreground(for: scheme))
                Spacer()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(HivraTheme.amber(for: scheme).opacity(0.14))

        case .asleep(let message):
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 2) {
                    Text("\(viewModel.instance.name) is asleep")
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                    Text(message)
                        .font(.system(size: 12))
                        .foregroundStyle(HivraTheme.secondary(for: scheme))
                }
                Spacer()
                Button(viewModel.isWaking ? "Waking…" : "Wake up") {
                    Task { await viewModel.wakeSpecialist() }
                }
                .font(.system(size: 13, weight: .semibold))
                .padding(.horizontal, 14)
                .frame(minHeight: 36)
                .foregroundStyle(HivraTheme.background(for: scheme))
                .background(RoundedRectangle(cornerRadius: 9).fill(HivraTheme.foreground(for: scheme)))
                .disabled(viewModel.isWaking)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(HivraTheme.surface(for: scheme))

        case .disconnected(let reason):
            HStack(spacing: 10) {
                Image(systemName: "wifi.slash")
                    .foregroundStyle(HivraTheme.crimson(for: scheme))
                Text(reason)
                    .font(.system(size: 13))
                    .foregroundStyle(HivraTheme.foreground(for: scheme))
                    .lineLimit(2)
                Spacer()
                Button("Retry") {
                    Task { await viewModel.connectToSpecialist() }
                }
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(HivraTheme.crimson(for: scheme))
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 10)
            .background(HivraTheme.crimson(for: scheme).opacity(0.08))
        }
    }

    private var emptyConversationCard: some View {
        VStack(alignment: .leading, spacing: 8) {
            EditorialEyebrow(text: "Live connection")
            Text("\(viewModel.instance.name) is ready.")
                .font(.system(size: 24, weight: .regular, design: .serif))
                .foregroundStyle(HivraTheme.foreground(for: scheme))
            Text("Send a message below to hand off your first task.")
                .font(.system(size: 14))
                .foregroundStyle(HivraTheme.secondary(for: scheme))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard()
    }

    private var composerBar: some View {
        VStack(spacing: 0) {
            Rectangle()
                .fill(HivraTheme.border(for: scheme))
                .frame(height: 1)
            HStack(alignment: .bottom, spacing: 10) {
                TextField("Message \(viewModel.instance.name)…", text: $draft, axis: .vertical)
                    .lineLimit(1 ... 5)
                    .font(.system(size: 15))
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .fill(HivraTheme.elevated(for: scheme))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 18, style: .continuous)
                            .stroke(HivraTheme.border(for: scheme), lineWidth: 1)
                    )

                if viewModel.isStreaming {
                    Button {
                        Task { await viewModel.stopGeneration() }
                    } label: {
                        Image(systemName: "stop.fill")
                            .font(.system(size: 14, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(width: 44, height: 44)
                            .background(Circle().fill(HivraTheme.crimson(for: scheme)))
                    }
                    .accessibilityLabel("Stop response")
                } else {
                    Button {
                        let text = draft
                        draft = ""
                        Task {
                            let sent = await viewModel.sendMessage(text)
                            if !sent && draft.isEmpty {
                                draft = text
                            }
                        }
                    } label: {
                        Image(systemName: "arrow.up")
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(HivraTheme.background(for: scheme))
                            .frame(width: 44, height: 44)
                            .background(
                                Circle()
                                    .fill(
                                        canSend
                                            ? HivraTheme.foreground(for: scheme)
                                            : HivraTheme.muted(for: scheme).opacity(0.4)
                                    )
                            )
                    }
                    .disabled(!canSend)
                    .accessibilityLabel("Send message")
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .background(HivraTheme.surface(for: scheme))
        }
    }

    private var canSend: Bool {
        viewModel.connectionState == .connected &&
            !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}

private struct MessageBubbleView: View {
    @Environment(\.colorScheme) private var scheme
    let message: ChatMessage
    let showTechnicalToolDetails: Bool

    @State private var showReasoning = false
    @State private var copied = false

    var body: some View {
        VStack(alignment: message.role == .user ? .trailing : .leading, spacing: 6) {
            if message.role == .user {
                Text(message.text)
                    .font(.system(size: 15))
                    .foregroundStyle(HivraTheme.background(for: scheme))
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .fill(HivraTheme.foreground(for: scheme))
                    )
                    .frame(maxWidth: .infinity, alignment: .trailing)
            } else {
                VStack(alignment: .leading, spacing: 8) {
                    if let reasoning = message.reasoning, !reasoning.isEmpty {
                        Button {
                            withAnimation(.easeInOut(duration: 0.18)) {
                                showReasoning.toggle()
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: showReasoning ? "chevron.down" : "chevron.right")
                                    .font(.system(size: 10, weight: .semibold))
                                Text("Thinking")
                                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                            }
                            .foregroundStyle(HivraTheme.muted(for: scheme))
                        }
                        .buttonStyle(.plain)

                        if showReasoning {
                            Text(reasoning)
                                .font(.system(size: 13))
                                .foregroundStyle(HivraTheme.secondary(for: scheme))
                                .padding(10)
                                .background(
                                    RoundedRectangle(cornerRadius: 10, style: .continuous)
                                        .fill(HivraTheme.surface(for: scheme))
                                )
                        }
                    }

                    if !message.tools.isEmpty {
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(message.tools) { tool in
                                HStack(spacing: 8) {
                                    if tool.isRunning {
                                        ProgressView().scaleEffect(0.7)
                                    } else {
                                        Image(systemName: "checkmark.circle.fill")
                                            .font(.system(size: 12))
                                            .foregroundStyle(HivraTheme.emerald)
                                    }
                                    Text(showTechnicalToolDetails ? tool.name : tool.consumerLabel)
                                        .font(.system(size: 12, weight: .medium, design: showTechnicalToolDetails ? .monospaced : .default))
                                        .foregroundStyle(HivraTheme.secondary(for: scheme))
                                    if showTechnicalToolDetails, let ctx = tool.context, !ctx.isEmpty {
                                        Text(ctx)
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundStyle(HivraTheme.muted(for: scheme))
                                            .lineLimit(1)
                                    }
                                }
                                .padding(.horizontal, 10)
                                .padding(.vertical, 6)
                                .background(
                                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                                        .fill(HivraTheme.surface(for: scheme))
                                )
                            }
                        }
                    }

                    if message.text.isEmpty && message.isStreaming {
                        HStack(spacing: 6) {
                            ProgressView().scaleEffect(0.75)
                            Text("Working…")
                                .font(.system(size: 14))
                                .foregroundStyle(HivraTheme.muted(for: scheme))
                        }
                    } else if !message.text.isEmpty {
                        MarkdownMessageContent(text: message.text)
                    }

                    if let warning = message.warning, !warning.isEmpty {
                        Text(warning)
                            .font(.system(size: 12))
                            .foregroundStyle(HivraTheme.amber(for: scheme))
                    }

                    if !message.isStreaming && !message.text.isEmpty {
                        Button {
                            UIPasteboard.general.string = message.text
                            HivraHaptics.light()
                            copied = true
                            Task {
                                try? await Task.sleep(for: .seconds(1.5))
                                copied = false
                            }
                        } label: {
                            Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                                .font(.system(size: 11, weight: .medium, design: .monospaced))
                                .foregroundStyle(copied ? HivraTheme.emerald : HivraTheme.muted(for: scheme))
                        }
                        .buttonStyle(.plain)
                        .padding(.top, 2)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .hivraCard(padding: 14)
            }
        }
    }
}

private struct MarkdownMessageContent: View {
    @Environment(\.colorScheme) private var scheme
    let text: String

    private enum Segment: Identifiable {
        case prose(id: Int, String)
        case code(id: Int, language: String?, String)

        var id: Int {
            switch self {
            case .prose(let id, _), .code(let id, _, _): id
            }
        }
    }

    private var segments: [Segment] {
        var result: [Segment] = []
        var buffer: [String] = []
        var inCode = false
        var codeLang: String?
        var idx = 0

        for line in text.split(separator: "\n", omittingEmptySubsequences: false).map(String.init) {
            if line.trimmingCharacters(in: .whitespaces).hasPrefix("```") {
                if inCode {
                    result.append(.code(id: idx, language: codeLang, buffer.joined(separator: "\n")))
                    idx += 1
                    buffer.removeAll()
                    codeLang = nil
                    inCode = false
                } else {
                    let prose = buffer.joined(separator: "\n").trimmingCharacters(in: .newlines)
                    if !prose.isEmpty {
                        result.append(.prose(id: idx, prose))
                        idx += 1
                    }
                    buffer.removeAll()
                    let lang = line.trimmingCharacters(in: .whitespaces).dropFirst(3).trimmingCharacters(in: .whitespaces)
                    codeLang = lang.isEmpty ? nil : lang
                    inCode = true
                }
            } else {
                buffer.append(line)
            }
        }

        let remaining = buffer.joined(separator: "\n")
        if inCode {
            result.append(.code(id: idx, language: codeLang, remaining))
        } else if !remaining.trimmingCharacters(in: .newlines).isEmpty {
            result.append(.prose(id: idx, remaining))
        }
        return result
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            ForEach(segments) { segment in
                switch segment {
                case .prose(_, let prose):
                    if let attributed = try? AttributedString(
                        markdown: prose,
                        options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)
                    ) {
                        Text(attributed)
                            .font(.system(size: 15))
                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                            .textSelection(.enabled)
                    } else {
                        Text(prose)
                            .font(.system(size: 15))
                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                            .textSelection(.enabled)
                    }
                case .code(_, let language, let code):
                    VStack(alignment: .leading, spacing: 6) {
                        if let language {
                            Text(language.uppercased())
                                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                .tracking(1)
                                .foregroundStyle(HivraTheme.muted(for: scheme))
                        }
                        ScrollView(.horizontal, showsIndicators: false) {
                            Text(code)
                                .font(.system(size: 13, design: .monospaced))
                                .foregroundStyle(HivraTheme.foreground(for: scheme))
                                .textSelection(.enabled)
                        }
                    }
                    .padding(10)
                    .frame(maxWidth: .infinity, alignment: .leading)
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
        }
    }
}

private struct SessionHistorySheet: View {
    @Environment(\.colorScheme) private var scheme
    let sessions: [ChatSessionSummary]
    let onNewChat: () -> Void
    let onSelect: (ChatSessionSummary) -> Void

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button(action: onNewChat) {
                        Label("New conversation", systemImage: "square.and.pencil")
                            .font(.system(size: 15, weight: .semibold))
                            .foregroundStyle(HivraTheme.crimson(for: scheme))
                    }
                }

                Section("Recent") {
                    if sessions.isEmpty {
                        Text("No earlier conversations yet.")
                            .foregroundStyle(.secondary)
                    } else {
                        ForEach(sessions) { session in
                            Button {
                                onSelect(session)
                            } label: {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(session.title)
                                        .font(.system(size: 15, weight: .medium))
                                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                                    if !session.preview.isEmpty {
                                        Text(session.preview)
                                            .font(.system(size: 13))
                                            .foregroundStyle(.secondary)
                                            .lineLimit(2)
                                    }
                                }
                                .padding(.vertical, 2)
                            }
                        }
                    }
                }
            }
            .navigationTitle("Conversations")
            .navigationBarTitleDisplayMode(.inline)
        }
    }
}
