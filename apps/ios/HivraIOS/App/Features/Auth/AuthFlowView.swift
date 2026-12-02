import AuthenticationServices
import HivraIOSCore
import SwiftUI

struct AuthFlowView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(AppState.self) private var appState

    @State private var email = ""
    @State private var code = ""
    @State private var showEmailForm = false

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 26) {
                HStack {
                    HivraWordmark(size: 28)
                    Spacer()
                    #if DEBUG
                    Text(appState.environment.displayName.uppercased())
                        .font(.system(size: 10, weight: .semibold, design: .monospaced))
                        .tracking(1.1)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .foregroundStyle(HivraTheme.crimson(for: scheme))
                        .background(
                            Capsule().fill(HivraTheme.crimson(for: scheme).opacity(0.1))
                        )
                    #endif
                }
                .padding(.top, 16)

                VStack(alignment: .leading, spacing: 12) {
                    EditorialEyebrow(text: "Always-on AI specialists")
                    Text("A capable team that keeps working when your phone is locked.")
                        .font(.system(size: 34, weight: .regular, design: .serif))
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                        .fixedSize(horizontal: false, vertical: true)
                    Text("Pick a specialist for your inbox, projects, writing, or research. Private workspace included—no setup required.")
                        .font(.system(size: 16))
                        .foregroundStyle(HivraTheme.secondary(for: scheme))
                        .fixedSize(horizontal: false, vertical: true)
                }

                if let error = appState.auth.errorMessage {
                    ErrorBanner(message: error)
                }

                if appState.auth.isAwaitingEmailCode {
                    emailCodeVerificationCard
                } else if showEmailForm {
                    emailEntryCard
                } else {
                    primaryAuthButtons
                }

                VStack(spacing: 6) {
                    Text("By continuing you agree to our Privacy Policy and Apple's Standard Terms of Use.")
                        .font(.system(size: 12))
                        .foregroundStyle(HivraTheme.muted(for: scheme))
                        .multilineTextAlignment(.center)
                    HStack(spacing: 16) {
                        Link("Privacy Policy", destination: HivraConstants.privacyPolicyURL)
                        Link("Terms of Use", destination: HivraConstants.appleStandardEULAURL)
                    }
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(HivraTheme.secondary(for: scheme))
                }
                .frame(maxWidth: .infinity)
                .padding(.top, 8)
            }
            .padding(.horizontal, 22)
            .padding(.bottom, 28)
        }
        .background(HivraTheme.background(for: scheme).ignoresSafeArea())
    }

    private var primaryAuthButtons: some View {
        VStack(spacing: 12) {
            if appState.auth.isAppleEnabled {
                Button {
                    Task {
                        let ok = await appState.auth.signInWithApple()
                        if ok { await appState.onSignedIn() }
                    }
                } label: {
                    HStack(spacing: 8) {
                        if appState.auth.isBusy {
                            ProgressView().tint(HivraTheme.background(for: scheme))
                        } else {
                            Image(systemName: "apple.logo")
                                .font(.system(size: 18, weight: .semibold))
                            Text("Continue with Apple")
                        }
                    }
                }
                .buttonStyle(HivraPrimaryButtonStyle())
                .disabled(appState.auth.isBusy)
            }

            if appState.auth.isGoogleEnabled {
                googleSignInButton(isPrimary: !appState.auth.isAppleEnabled)
            }

            Button {
                withAnimation(.easeInOut(duration: 0.2)) {
                    showEmailForm = true
                }
            } label: {
                Label("Continue with Email", systemImage: "envelope")
            }
            .buttonStyle(HivraSecondaryButtonStyle())
            .disabled(appState.auth.isBusy)
        }
    }

    @ViewBuilder
    private func googleSignInButton(isPrimary: Bool) -> some View {
        let button = Button {
            Task {
                let ok = await appState.auth.signInWithGoogle()
                if ok { await appState.onSignedIn() }
            }
        } label: {
            HStack(spacing: 8) {
                if appState.auth.isBusy && isPrimary {
                    ProgressView().tint(HivraTheme.background(for: scheme))
                } else {
                    Image(systemName: "globe")
                        .font(.system(size: 16, weight: .semibold))
                    Text("Continue with Google")
                }
            }
        }
        .disabled(appState.auth.isBusy)

        if isPrimary {
            button.buttonStyle(HivraPrimaryButtonStyle())
        } else {
            button.buttonStyle(HivraSecondaryButtonStyle())
        }
    }

    private var emailEntryCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            EditorialEyebrow(text: "Sign in with email")
            TextField("you@example.com", text: $email)
                .textContentType(.emailAddress)
                .keyboardType(.emailAddress)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .font(.system(size: 16))
                .padding(14)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(HivraTheme.surface(for: scheme))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(HivraTheme.border(for: scheme), lineWidth: 1)
                )

            Button {
                Task {
                    _ = await appState.auth.startEmailCode(email: email)
                }
            } label: {
                if appState.auth.isBusy {
                    ProgressView().tint(.white)
                } else {
                    Text("Send 6-digit code")
                }
            }
            .buttonStyle(HivraAccentButtonStyle())
            .disabled(appState.auth.isBusy || email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

            Button("Back") {
                withAnimation { showEmailForm = false }
            }
            .buttonStyle(HivraSecondaryButtonStyle())
        }
        .hivraCard()
    }

    private var emailCodeVerificationCard: some View {
        VStack(alignment: .leading, spacing: 14) {
            EditorialEyebrow(text: "Check your inbox")
            Text("Enter the verification code sent to \(email)")
                .font(.system(size: 14))
                .foregroundStyle(HivraTheme.secondary(for: scheme))

            TextField("123456", text: $code)
                .textContentType(.oneTimeCode)
                .keyboardType(.numberPad)
                .font(.system(size: 22, weight: .semibold, design: .monospaced))
                .multilineTextAlignment(.center)
                .padding(14)
                .background(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .fill(HivraTheme.surface(for: scheme))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .stroke(HivraTheme.border(for: scheme), lineWidth: 1)
                )

            Button {
                Task {
                    let ok = await appState.auth.verifyEmailCode(code)
                    if ok { await appState.onSignedIn() }
                }
            } label: {
                if appState.auth.isBusy {
                    ProgressView().tint(.white)
                } else {
                    Text("Verify and continue")
                }
            }
            .buttonStyle(HivraAccentButtonStyle())
            .disabled(appState.auth.isBusy || code.trimmingCharacters(in: .whitespacesAndNewlines).count < 4)

            Button("Use a different email") {
                code = ""
                appState.auth.cancelEmailCodeFlow()
            }
            .buttonStyle(HivraSecondaryButtonStyle())
        }
        .hivraCard()
    }
}
