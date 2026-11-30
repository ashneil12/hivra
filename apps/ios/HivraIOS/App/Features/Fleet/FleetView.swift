import HivraIOSCore
import SwiftUI

struct FleetView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(AppState.self) private var appState

    @State private var webTarget: WebSurfaceTarget?

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    HStack(alignment: .top) {
                        EditorialHeader(
                            eyebrow: "Power-user mode",
                            title: "Fleet & Computers",
                            subtitle: "Every Hivra computer and agent on \(appState.environment.displayName)."
                        )
                    }

                    Button {
                        let url = appState.environment.baseURL.appendingPathComponent("dashboard/launch")
                        webTarget = WebSurfaceTarget(url: url)
                    } label: {
                        Label("Open Web Launch Wizard", systemImage: "safari")
                    }
                    .buttonStyle(HivraSecondaryButtonStyle())

                    if !appState.hivraAgents.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            EditorialEyebrow(text: "Hivra Computers & Agents", accent: false)
                            ForEach(appState.hivraAgents) { agent in
                                Button {
                                    webTarget = WebSurfaceTarget(url: agent.dashboardURL(on: appState.environment))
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
                                                tone: agent.status.lowercased() == "running" ? .online : .asleep
                                            )
                                        }
                                        if let cpu = agent.cpu, let ram = agent.ram {
                                            Text("\(formatCPU(cpu)) vCPU · \(ram) MB RAM")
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
                                    let url = appState.environment.baseURL.appendingPathComponent("dashboard/instances/\(inst.id)")
                                    webTarget = WebSurfaceTarget(url: url)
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
                                            }
                                        }
                                        Spacer()
                                        Image(systemName: "arrow.up.right.square")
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
                        Text("No computers or agents found on this account.")
                            .font(.system(size: 14))
                            .foregroundStyle(HivraTheme.secondary(for: scheme))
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
            .sheet(item: $webTarget) { target in
                SafariWebSheet(url: target.url)
                    .ignoresSafeArea()
            }
            .task {
                await appState.refreshHivraAgents()
            }
        }
    }

    private func formatCPU(_ value: Double) -> String {
        value.truncatingRemainder(dividingBy: 1) == 0 ? String(Int(value)) : String(format: "%.1f", value)
    }
}
