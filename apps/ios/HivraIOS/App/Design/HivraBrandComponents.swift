import SwiftUI

struct HivraWordmark: View {
    @Environment(\.colorScheme) private var scheme
    var size: CGFloat = 26

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text("H.")
                .font(.system(size: size, weight: .medium, design: .serif))
                .italic()
                .foregroundStyle(HivraTheme.crimson(for: scheme))
            Text("HIVRA")
                .font(.system(size: max(11, size * 0.44), weight: .semibold))
                .tracking(3.2)
                .foregroundStyle(HivraTheme.foreground(for: scheme))
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Hivra")
    }
}

struct EditorialEyebrow: View {
    @Environment(\.colorScheme) private var scheme
    let text: String
    var accent: Bool = true

    var body: some View {
        Text(text.uppercased())
            .font(.system(size: 11, weight: .semibold, design: .monospaced))
            .tracking(1.3)
            .foregroundStyle(accent ? HivraTheme.crimson(for: scheme) : HivraTheme.muted(for: scheme))
    }
}

struct EditorialHeader: View {
    @Environment(\.colorScheme) private var scheme
    let eyebrow: String
    let title: String
    let subtitle: String?

    init(eyebrow: String, title: String, subtitle: String? = nil) {
        self.eyebrow = eyebrow
        self.title = title
        self.subtitle = subtitle
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            EditorialEyebrow(text: eyebrow)
            Text(title)
                .font(.system(size: 30, weight: .regular, design: .serif))
                .foregroundStyle(HivraTheme.foreground(for: scheme))
                .fixedSize(horizontal: false, vertical: true)
            if let subtitle, !subtitle.isEmpty {
                Text(subtitle)
                    .font(.system(size: 15))
                    .foregroundStyle(HivraTheme.secondary(for: scheme))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

enum HivraStatusTone {
    case online
    case warming
    case attention
    case asleep
}

struct StatusPill: View {
    @Environment(\.colorScheme) private var scheme
    let label: String
    let tone: HivraStatusTone

    private var dotColor: Color {
        switch tone {
        case .online: HivraTheme.emerald
        case .warming: HivraTheme.amber(for: scheme)
        case .attention: HivraTheme.crimson(for: scheme)
        case .asleep: HivraTheme.muted(for: scheme)
        }
    }

    var body: some View {
        HStack(spacing: 6) {
            Circle()
                .fill(dotColor)
                .frame(width: 7, height: 7)
            Text(label)
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(HivraTheme.foreground(for: scheme))
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 5)
        .background(
            Capsule(style: .continuous)
                .fill(HivraTheme.surface(for: scheme))
        )
        .overlay(
            Capsule(style: .continuous)
                .stroke(HivraTheme.border(for: scheme), lineWidth: 1)
        )
    }
}

struct ErrorBanner: View {
    @Environment(\.colorScheme) private var scheme
    let message: String
    var onDismiss: (() -> Void)?

    var body: some View {
        HStack(alignment: .top, spacing: 10) {
            Image(systemName: "exclamationmark.circle.fill")
                .foregroundStyle(HivraTheme.crimson(for: scheme))
                .padding(.top, 1)
            Text(message)
                .font(.system(size: 14))
                .foregroundStyle(HivraTheme.foreground(for: scheme))
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            if let onDismiss {
                Button(action: onDismiss) {
                    Image(systemName: "xmark")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(HivraTheme.muted(for: scheme))
                        .frame(width: 28, height: 28)
                }
            }
        }
        .padding(12)
        .background(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .fill(HivraTheme.crimson(for: scheme).opacity(0.08))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .stroke(HivraTheme.crimson(for: scheme).opacity(0.3), lineWidth: 1)
        )
    }
}
