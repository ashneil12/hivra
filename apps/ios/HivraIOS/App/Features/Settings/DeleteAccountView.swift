import HivraIOSCore
import SwiftUI

struct DeleteAccountView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss
    @Environment(AppState.self) private var appState

    @State private var confirmationText = ""
    @State private var isDeleting = false
    @State private var errorMessage: String?
    @State private var completionNote: String?

    private var canConfirm: Bool {
        confirmationText.trimmingCharacters(in: .whitespacesAndNewlines) == HivraConstants.accountDeleteConfirmToken
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 18) {
                    EditorialHeader(
                        eyebrow: "Permanent action",
                        title: "Delete your account",
                        subtitle: "This permanently stops and removes all of your specialists, removes push tokens, and deletes your Hivra account."
                    )

                    if let completionNote {
                        VStack(alignment: .leading, spacing: 12) {
                            EditorialEyebrow(text: "Account deleted")
                            Text(completionNote)
                                .font(.system(size: 14))
                                .foregroundStyle(HivraTheme.foreground(for: scheme))
                            Button("Done") {
                                Task {
                                    await appState.signOut()
                                    dismiss()
                                }
                            }
                            .buttonStyle(HivraPrimaryButtonStyle())
                        }
                        .hivraCard()
                    } else {
                        if let errorMessage {
                            ErrorBanner(message: errorMessage) { self.errorMessage = nil }
                        }

                        VStack(alignment: .leading, spacing: 10) {
                            Text("Important: App Store billing")
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(HivraTheme.foreground(for: scheme))
                            Text("If you subscribed through the App Store, cancel the subscription in your iOS Settings — deleting your account does not stop Apple billing.")
                                .font(.system(size: 13))
                                .foregroundStyle(HivraTheme.secondary(for: scheme))
                        }
                        .hivraCard()

                        VStack(alignment: .leading, spacing: 8) {
                            Text("Type \(HivraConstants.accountDeleteConfirmToken) to confirm")
                                .font(.system(size: 12, weight: .semibold, design: .monospaced))
                                .foregroundStyle(HivraTheme.secondary(for: scheme))
                            TextField(HivraConstants.accountDeleteConfirmToken, text: $confirmationText)
                                .textInputAutocapitalization(.characters)
                                .autocorrectionDisabled()
                                .font(.system(size: 15, design: .monospaced))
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
                        .hivraCard()

                        Button {
                            Task { await performDelete() }
                        } label: {
                            if isDeleting {
                                ProgressView().tint(.white)
                            } else {
                                Text("Permanently Delete Account")
                            }
                        }
                        .buttonStyle(HivraAccentButtonStyle())
                        .disabled(!canConfirm || isDeleting)
                    }
                }
                .padding(20)
            }
            .background(HivraTheme.background(for: scheme).ignoresSafeArea())
            .interactiveDismissDisabled(isDeleting || completionNote != nil)
            .toolbar {
                if !isDeleting && completionNote == nil {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Cancel") { dismiss() }
                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                    }
                }
            }
        }
    }

    private func performDelete() async {
        isDeleting = true
        errorMessage = nil
        defer { isDeleting = false }

        do {
            let response = try await appState.apiClient.deleteAccount()
            HivraHaptics.warning()
            completionNote = response.note ?? "Your Hivra account has been deleted. If you subscribed through the App Store, cancel the subscription in your iOS Settings."
        } catch {
            errorMessage = error.localizedDescription
        }
    }
}
