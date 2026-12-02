import Foundation
import HivraIOSCore
import UIKit
import UserNotifications

@Observable
@MainActor
final class PushNotificationService: NSObject {
    private(set) var authorizationStatus: UNAuthorizationStatus = .notDetermined
    private(set) var deviceTokenHex: String?
    private(set) var isRegisteredWithServer = false

    var onDeepLink: ((HivraDeepLink) -> Void)?

    override init() {
        super.init()
        UNUserNotificationCenter.current().delegate = self
    }

    func refreshAuthorizationStatus() async {
        let settings = await UNUserNotificationCenter.current().notificationSettings()
        authorizationStatus = settings.authorizationStatus
    }

    func requestPermissionAndRegister() async -> Bool {
        do {
            let granted = try await UNUserNotificationCenter.current().requestAuthorization(
                options: [.alert, .badge, .sound]
            )
            await refreshAuthorizationStatus()
            if granted {
                UIApplication.shared.registerForRemoteNotifications()
            }
            return granted
        } catch {
            return false
        }
    }

    func handleRegisteredDeviceToken(_ data: Data, apiClient: HivraAPIClient, environment: HivraEnvironment) async {
        let hex = data.map { String(format: "%02x", $0) }.joined()
        self.deviceTokenHex = hex
        do {
            try await apiClient.registerApnsPushToken(hex, environment: environment.apnsEnvironment)
            self.isRegisteredWithServer = true
        } catch {
            // Best-effort: if Canary does not yet have the APNs migration deployed, fail soft without blocking the app.
            self.isRegisteredWithServer = false
        }
    }

    func unregisterFromServer(apiClient: HivraAPIClient, environment: HivraEnvironment) async {
        guard let hex = deviceTokenHex else { return }
        try? await apiClient.disableApnsPushToken(hex, environment: environment.apnsEnvironment)
        isRegisteredWithServer = false
    }
}

extension PushNotificationService: UNUserNotificationCenterDelegate {
    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification
    ) async -> UNNotificationPresentationOptions {
        [.banner, .sound, .badge]
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse
    ) async {
        let userInfo = response.notification.request.content.userInfo
        let urlString = userInfo["url"] as? String
        if let urlString, let link = DeepLinkRouter.parse(string: urlString) {
            await MainActor.run {
                self.onDeepLink?(link)
            }
        }
    }
}
