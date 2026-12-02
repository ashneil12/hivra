import HivraIOSCore
import SwiftUI

struct ApprovalCardView: View {
    @Environment(\.colorScheme) private var scheme
    let prompt: ApprovalPrompt
    let isSubmitting: Bool
    let onChoose: (ApprovalChoice) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 8) {
                Image(systemName: "hand.raised.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(HivraTheme.amber(for: scheme))
                EditorialEyebrow(text: "Approval requested", accent: false)
                Spacer()
            }

            if !prompt.description.isEmpty {
                Text(prompt.description)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(HivraTheme.foreground(for: scheme))
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let risk = prompt.risk, !risk.isEmpty {
                Text(risk)
                    .font(.system(size: 13))
                    .foregroundStyle(HivraTheme.secondary(for: scheme))
                    .fixedSize(horizontal: false, vertical: true)
            }

            let detailText: String = {
                if !prompt.command.isEmpty { return prompt.command }
                if let path = prompt.path, !path.isEmpty { return path }
                if let host = prompt.host, !host.isEmpty { return host }
                return ""
            }()

            if !detailText.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    Text(detailText)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                        .textSelection(.enabled)
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(HivraTheme.surface(for: scheme))
                )
            }

            HStack(spacing: 8) {
                ForEach(prompt.choices, id: \.self) { choice in
                    Button {
                        HivraHaptics.medium()
                        onChoose(choice)
                    } label: {
                        Text(choice.label)
                            .font(.system(size: 13, weight: .semibold))
                            .frame(maxWidth: .infinity, minHeight: 40)
                            .padding(.horizontal, 8)
                            .foregroundStyle(choiceForeground(for: choice))
                            .background(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .fill(choiceBackground(for: choice))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 10, style: .continuous)
                                    .stroke(choiceBorder(for: choice), lineWidth: 1)
                            )
                    }
                    .disabled(isSubmitting)
                }
            }
        }
        .hivraCard(padding: 14, highlighted: true)
    }

    private func choiceForeground(for choice: ApprovalChoice) -> Color {
        switch choice {
        case .once: HivraTheme.background(for: scheme)
        case .deny: HivraTheme.crimson(for: scheme)
        case .session, .always: HivraTheme.foreground(for: scheme)
        }
    }

    private func choiceBackground(for choice: ApprovalChoice) -> Color {
        switch choice {
        case .once: HivraTheme.foreground(for: scheme)
        case .deny: HivraTheme.crimson(for: scheme).opacity(0.08)
        case .session, .always: HivraTheme.surface(for: scheme)
        }
    }

    private func choiceBorder(for choice: ApprovalChoice) -> Color {
        switch choice {
        case .once: .clear
        case .deny: HivraTheme.crimson(for: scheme).opacity(0.35)
        case .session, .always: HivraTheme.border(for: scheme)
        }
    }
}
