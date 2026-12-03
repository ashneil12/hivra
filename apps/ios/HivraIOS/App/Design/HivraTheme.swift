import SwiftUI
import UIKit

enum HivraAppearanceMode: String, CaseIterable, Identifiable {
    case system
    case light
    case dark

    var id: String { rawValue }

    var label: String {
        switch self {
        case .system: "System"
        case .light: "Light"
        case .dark: "Dark"
        }
    }

    var colorScheme: ColorScheme? {
        switch self {
        case .system: nil
        case .light: .light
        case .dark: .dark
        }
    }
}

/// Hivra Editorial Vellum design tokens (synced with `HivraDesign.swift` and `globals.css`).
enum HivraTheme {
    // Brand crimson
    static func crimson(for scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 1.0, green: 0.227, blue: 0.231) // #FF3A3B
            : Color(red: 1.0, green: 0.173, blue: 0.176) // #FF2C2D
    }

    // Canvas & surfaces
    static func background(for scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.051, green: 0.051, blue: 0.051) // #0D0D0D
            : Color(red: 0.992, green: 0.988, blue: 0.976) // #FDFCF9
    }

    static func surface(for scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.078, green: 0.078, blue: 0.078) // #141414
            : Color(red: 0.965, green: 0.957, blue: 0.937) // #F6F4EF
    }

    static func elevated(for scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.102, green: 0.102, blue: 0.102) // #1A1A1A
            : Color.white
    }

    // Ink & borders
    static func foreground(for scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.992, green: 0.988, blue: 0.976) // #FDFCF9
            : Color(red: 0.102, green: 0.102, blue: 0.102) // #1A1A1A
    }

    static func secondary(for scheme: ColorScheme) -> Color {
        foreground(for: scheme).opacity(scheme == .dark ? 0.72 : 0.68)
    }

    static func muted(for scheme: ColorScheme) -> Color {
        foreground(for: scheme).opacity(0.45)
    }

    static func border(for scheme: ColorScheme) -> Color {
        foreground(for: scheme).opacity(0.12)
    }

    // Status semantics
    static let emerald = Color(red: 0.133, green: 0.773, blue: 0.369) // #22C55E
    static func amber(for scheme: ColorScheme) -> Color {
        scheme == .dark
            ? Color(red: 0.831, green: 0.686, blue: 0.216) // #D4AF37
            : Color(red: 0.773, green: 0.627, blue: 0.349) // #C5A059
    }

    // Corner radii
    static let cardRadius: CGFloat = 14
    static let pillRadius: CGFloat = 10
}

@MainActor
enum HivraHaptics {
    static func light() {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
    }

    static func medium() {
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
    }

    static func success() {
        UINotificationFeedbackGenerator().notificationOccurred(.success)
    }

    static func warning() {
        UINotificationFeedbackGenerator().notificationOccurred(.warning)
    }
}

struct HivraPrimaryButtonStyle: ButtonStyle {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 16, weight: .semibold))
            .frame(maxWidth: .infinity, minHeight: 52)
            .padding(.horizontal, 18)
            .foregroundStyle(HivraTheme.background(for: scheme))
            .background(
                RoundedRectangle(cornerRadius: HivraTheme.cardRadius, style: .continuous)
                    .fill(HivraTheme.foreground(for: scheme))
            )
            .opacity(isEnabled ? (configuration.isPressed ? 0.82 : 1.0) : 0.4)
            .scaleEffect(configuration.isPressed ? 0.99 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

struct HivraAccentButtonStyle: ButtonStyle {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 16, weight: .semibold))
            .frame(maxWidth: .infinity, minHeight: 52)
            .padding(.horizontal, 18)
            .foregroundStyle(Color.white)
            .background(
                RoundedRectangle(cornerRadius: HivraTheme.cardRadius, style: .continuous)
                    .fill(HivraTheme.crimson(for: scheme))
            )
            .opacity(isEnabled ? (configuration.isPressed ? 0.82 : 1.0) : 0.4)
            .scaleEffect(configuration.isPressed ? 0.99 : 1.0)
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

struct HivraSecondaryButtonStyle: ButtonStyle {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.system(size: 15, weight: .medium))
            .frame(maxWidth: .infinity, minHeight: 48)
            .padding(.horizontal, 16)
            .foregroundStyle(HivraTheme.foreground(for: scheme))
            .background(
                RoundedRectangle(cornerRadius: HivraTheme.cardRadius, style: .continuous)
                    .fill(HivraTheme.elevated(for: scheme))
            )
            .overlay(
                RoundedRectangle(cornerRadius: HivraTheme.cardRadius, style: .continuous)
                    .stroke(HivraTheme.border(for: scheme), lineWidth: 1)
            )
            .opacity(isEnabled ? (configuration.isPressed ? 0.78 : 1.0) : 0.4)
    }
}

struct HivraCardModifier: ViewModifier {
    @Environment(\.colorScheme) private var scheme
    var padding: CGFloat = 16
    var highlighted: Bool = false

    func body(content: Content) -> some View {
        content
            .padding(padding)
            .background(
                RoundedRectangle(cornerRadius: HivraTheme.cardRadius, style: .continuous)
                    .fill(HivraTheme.elevated(for: scheme))
            )
            .overlay(
                RoundedRectangle(cornerRadius: HivraTheme.cardRadius, style: .continuous)
                    .stroke(
                        highlighted ? HivraTheme.crimson(for: scheme) : HivraTheme.border(for: scheme),
                        lineWidth: highlighted ? 1.5 : 1
                    )
            )
    }
}

extension View {
    func hivraCard(padding: CGFloat = 16, highlighted: Bool = false) -> some View {
        modifier(HivraCardModifier(padding: padding, highlighted: highlighted))
    }
}
