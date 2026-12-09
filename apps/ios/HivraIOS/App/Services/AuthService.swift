import AuthenticationServices
import ClerkKit
import Foundation
import HivraIOSCore

@Observable
@MainActor
final class AuthService {
    enum EmailCodeFlow {
        case signIn(SignIn)
        case signUp(SignUp)
    }

    private(set) var isLoaded = false
    private(set) var isSignedIn = false
    private(set) var userEmail: String?
    private(set) var userDisplayName: String?
    private(set) var isAppleEnabled = false
    private(set) var isGoogleEnabled = true
    private(set) var isBusy = false
    private(set) var errorMessage: String?

    private var activeEmailFlow: EmailCodeFlow?

    var isAwaitingEmailCode: Bool {
        activeEmailFlow != nil
    }

    func configure(environment: HivraEnvironment) async {
        Clerk.configure(publishableKey: environment.clerkPublishableKey)
        // Wait for Clerk's environment and initial session restoration (up to 8s on slow cellular).
        for _ in 0 ..< 80 {
            if Clerk.shared.isLoaded { break }
            try? await Task.sleep(for: .milliseconds(100))
        }
        syncFromClerk()
        isLoaded = true
    }

    func syncFromClerk() {
        let user = Clerk.shared.user
        let session = Clerk.shared.session
        isSignedIn = (user != nil && session != nil)
        userEmail = user?.primaryEmailAddress?.emailAddress
        let full = [user?.firstName, user?.lastName]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        userDisplayName = full.isEmpty ? userEmail : full

        if let social = Clerk.shared.environment?.userSettings.social, !social.isEmpty {
            isAppleEnabled = social.values.contains { $0.strategy == "oauth_apple" && $0.enabled }
            isGoogleEnabled = social.values.contains { $0.strategy == "oauth_google" && $0.enabled }
        }
    }

    func getBearerToken() async throws -> String? {
        do {
            return try await Clerk.shared.auth.getToken()
        } catch where Self.isNetworkConnectionLost(error) {
            try? await Task.sleep(for: .milliseconds(250))
            return try await Clerk.shared.auth.getToken()
        }
    }

    private static func isNetworkConnectionLost(_ error: Error, depth: Int = 0) -> Bool {
        guard depth < 8 else { return false }
        if let urlError = error as? URLError, urlError.code == .networkConnectionLost {
            return true
        }
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorNetworkConnectionLost {
            return true
        }
        if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? Error {
            return isNetworkConnectionLost(underlying, depth: depth + 1)
        }
        return false
    }

    func signInWithApple() async -> Bool {
        guard !isBusy else { return false }
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }

        do {
            _ = try await Clerk.shared.auth.signInWithApple()
            syncFromClerk()
            HivraHaptics.success()
            return isSignedIn
        } catch let authErr as ASAuthorizationError where authErr.code == .canceled {
            return false
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    func signInWithGoogle() async -> Bool {
        guard !isBusy else { return false }
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }

        do {
            _ = try await Clerk.shared.auth.signInWithOAuth(provider: .google)
            syncFromClerk()
            HivraHaptics.success()
            return isSignedIn
        } catch let webErr as ASWebAuthenticationSessionError where webErr.code == .canceledLogin {
            return false
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    func startEmailCode(email: String) async -> Bool {
        guard !isBusy else { return false }
        let trimmed = email.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard trimmed.contains("@"), trimmed.contains(".") else {
            errorMessage = "Enter a valid email address."
            return false
        }

        isBusy = true
        errorMessage = nil
        defer { isBusy = false }

        do {
            let signIn = try await Clerk.shared.auth.signInWithEmailCode(emailAddress: trimmed)
            activeEmailFlow = .signIn(signIn)
            return true
        } catch let signInError {
            // Only fall through to sign-up when Clerk reports no existing account for this email.
            let desc = signInError.localizedDescription.lowercased()
            let looksMissing = desc.contains("not found") || desc.contains("couldn't find") || desc.contains("no account") || desc.contains("identifier")
            guard looksMissing else {
                errorMessage = signInError.localizedDescription
                return false
            }
            do {
                let signUp = try await Clerk.shared.auth.signUp(emailAddress: trimmed)
                let prepared = try await signUp.sendEmailCode()
                activeEmailFlow = .signUp(prepared)
                return true
            } catch let signUpError {
                errorMessage = signUpError.localizedDescription
                return false
            }
        }
    }

    func verifyEmailCode(_ code: String) async -> Bool {
        guard !isBusy else { return false }
        let cleaned = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard cleaned.count >= 4 else {
            errorMessage = "Enter the verification code sent to your email."
            return false
        }
        guard let flow = activeEmailFlow else {
            errorMessage = "Start by entering your email address."
            return false
        }

        isBusy = true
        errorMessage = nil
        defer { isBusy = false }

        func attemptVerify() async throws {
            switch flow {
            case .signIn(let signIn):
                _ = try await signIn.verifyCode(cleaned)
            case .signUp(let signUp):
                _ = try await signUp.verifyEmailCode(cleaned)
            }
        }

        do {
            do {
                try await attemptVerify()
            } catch where Self.isNetworkConnectionLost(error) {
                // Users routinely switch to Mail/Gmail to copy their OTP and return to a
                // stale iOS keep-alive socket (-1005). Wait briefly and try once on a fresh socket.
                try? await Task.sleep(for: .milliseconds(250))
                syncFromClerk()
                if !isSignedIn {
                    try await attemptVerify()
                }
            }
            syncFromClerk()
            guard isSignedIn else {
                errorMessage = "Verification did not complete sign-in. Please try again."
                return false
            }
            activeEmailFlow = nil
            HivraHaptics.success()
            return true
        } catch {
            errorMessage = error.localizedDescription
            return false
        }
    }

    func cancelEmailCodeFlow() {
        activeEmailFlow = nil
        errorMessage = nil
    }

    func signOut() async {
        guard !isBusy else { return }
        isBusy = true
        errorMessage = nil
        defer { isBusy = false }
        try? await Clerk.shared.auth.signOut()
        activeEmailFlow = nil
        syncFromClerk()
    }
}
