import HivraIOSCore
import SwiftUI

struct FleetView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(AppState.self) private var appState

    @State private var selectedAgent: HivraComputerAgent?
    @State private var selectedInstance: AgentInstanceSummary?
    @State private var showPowerLaunch = false

    private var onlineCount: Int {
        appState.hivraAgents.filter { $0.status.lowercased() == "running" }.count
            + appState.instances.filter { $0.isRunning }.count
    }

    private var fleetSubtitle: String {
        #if DEBUG
        "Native control over every computer and specialist on \(appState.environment.displayName)."
        #else
        "Native control over every computer and specialist."
        #endif
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    HStack(alignment: .top) {
                        EditorialHeader(
                            eyebrow: "Power-user mode",
                            title: "Fleet & Computers",
                            subtitle: fleetSubtitle
                        )
                        Spacer()
                        Button {
                            HivraHaptics.light()
                            showPowerLaunch = true
                        } label: {
                            Label("Launch", systemImage: "plus")
                                .font(.system(size: 13, weight: .semibold))
                                .padding(.horizontal, 12)
                                .frame(minHeight: 34)
                                .foregroundStyle(HivraTheme.background(for: scheme))
                                .background(Capsule().fill(HivraTheme.foreground(for: scheme)))
                        }
                    }

                    summaryStrip

                    if !appState.hivraAgents.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            EditorialEyebrow(text: "Hivra Computers & Agents", accent: false)
                            ForEach(appState.hivraAgents) { agent in
                                Button {
                                    HivraHaptics.light()
                                    selectedAgent = agent
                                } label: {
                                    VStack(alignment: .leading, spacing: 8) {
                                        HStack {
                                            VStack(alignment: .leading, spacing: 2) {
                                                Text(agent.name)
                                                    .font(.system(size: 17, weight: .semibold))
                                                    .foregroundStyle(HivraTheme.foreground(for: scheme))
                                                Text("\(agent.runtimeDisplayName) · \(agent.placementLabel)")
                                                    .font(.system(size: 12, design: .monospaced))
                                                    .foregroundStyle(HivraTheme.secondary(for: scheme))
                                            }
                                            Spacer()
                                            StatusPill(
                                                label: agent.status.capitalized,
                                                tone: toneForStatus(agent.status)
                                            )
                                            Image(systemName: "chevron.right")
                                                .font(.system(size: 12, weight: .semibold))
                                                .foregroundStyle(HivraTheme.muted(for: scheme))
                                        }
                                        if let cpu = agent.cpu, let ram = agent.ram {
                                            Text("\(formatCPU(cpu)) vCPU · \(ram) GB RAM")
                                                .font(.system(size: 11, design: .monospaced))
                                                .foregroundStyle(HivraTheme.muted(for: scheme))
                                        }
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .hivraCard(padding: 14)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }

                    if !appState.instances.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            EditorialEyebrow(text: "Hermes Specialists", accent: false)
                            ForEach(appState.instances) { inst in
                                Button {
                                    HivraHaptics.light()
                                    selectedInstance = inst
                                } label: {
                                    HStack {
                                        VStack(alignment: .leading, spacing: 3) {
                                            Text(inst.name)
                                                .font(.system(size: 16, weight: .semibold))
                                                .foregroundStyle(HivraTheme.foreground(for: scheme))
                                            if let cpu = inst.cpuLimit, let ram = inst.ramLimit {
                                                Text("\(formatCPU(cpu)) vCPU · \(ram) MB RAM · \(inst.status)")
                                                    .font(.system(size: 11, design: .monospaced))
                                                    .foregroundStyle(HivraTheme.muted(for: scheme))
                                            } else {
                                                Text(inst.consumerStatusLabel)
                                                    .font(.system(size: 11, design: .monospaced))
                                                    .foregroundStyle(HivraTheme.muted(for: scheme))
                                            }
                                        }
                                        Spacer()
                                        StatusPill(
                                            label: inst.consumerStatusLabel,
                                            tone: inst.isRunning ? .online : (inst.isProvisioning ? .warming : .asleep)
                                        )
                                        Image(systemName: "chevron.right")
                                            .font(.system(size: 12, weight: .semibold))
                                            .foregroundStyle(HivraTheme.muted(for: scheme))
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .hivraCard(padding: 14)
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }

                    if appState.hivraAgents.isEmpty && appState.instances.isEmpty {
                        VStack(alignment: .leading, spacing: 12) {
                            Text("No computers or specialists found on this account.")
                                .font(.system(size: 14))
                                .foregroundStyle(HivraTheme.secondary(for: scheme))
                            Button("Launch Computer or Specialist") {
                                showPowerLaunch = true
                            }
                            .buttonStyle(HivraPrimaryButtonStyle())
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .hivraCard()
                    }
                }
                .padding(18)
            }
            .refreshable {
                await appState.refreshAll()
            }
            .background(HivraTheme.background(for: scheme).ignoresSafeArea())
            .navigationDestination(item: $selectedAgent) { agent in
                HivraAgentDetailView(agent: agent)
                    .id(agent.id)
            }
            .navigationDestination(item: $selectedInstance) { instance in
                HermesInstanceDetailView(instance: instance)
                    .id(instance.id)
            }
            .sheet(isPresented: $showPowerLaunch) {
                PowerLaunchView { created in
                    selectedAgent = created
                }
            }
            .task {
                await appState.refreshHivraAgents()
            }
        }
    }

    private var summaryStrip: some View {
        HStack(spacing: 10) {
            fleetStat(label: "Online", value: "\(onlineCount)")
            fleetStat(label: "Computers", value: "\(appState.hivraAgents.count)")
            fleetStat(label: "Specialists", value: "\(appState.instances.count)")
        }
    }

    private func fleetStat(label: String, value: String) -> some View {
        VStack(alignment: .leading, spacing: 3) {
            Text(label.uppercased())
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundStyle(HivraTheme.muted(for: scheme))
            Text(value)
                .font(.system(size: 20, weight: .semibold, design: .monospaced))
                .foregroundStyle(HivraTheme.foreground(for: scheme))
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .hivraCard(padding: 12)
    }

    private func toneForStatus(_ status: String) -> HivraStatusTone {
        switch status.lowercased() {
        case "running": .online
        case "provisioning", "starting", "restarting": .warming
        case "error", "failed": .attention
        default: .asleep
        }
    }

    private func formatCPU(_ value: Double) -> String {
        value.truncatingRemainder(dividingBy: 1) == 0 ? String(Int(value)) : String(format: "%.1f", value)
    }
}
