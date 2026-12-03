import Foundation

/// Target Hivra control-plane environment.
public enum HivraEnvironment: String, CaseIterable, Codable, Sendable, Identifiable {
    case canary
    case production

    public var id: String { rawValue }

    public var displayName: String {
        switch self {
        case .canary: "Canary"
        case .production: "Production"
        }
    }

    public var baseURL: URL {
        switch self {
        case .canary: URL(string: "https://canary.hermesos.cloud")!
        case .production: URL(string: "https://hivra.cloud")!
        }
    }

    public var clerkPublishableKey: String {
        let envKey = self == .canary ? "CLERK_PUBLISHABLE_KEY_CANARY" : "CLERK_PUBLISHABLE_KEY_PRODUCTION"
        if let fromInfo = Bundle.main.object(forInfoDictionaryKey: envKey) as? String, !fromInfo.isEmpty {
            return fromInfo
        }
        if let fromEnv = ProcessInfo.processInfo.environment[envKey], !fromEnv.isEmpty {
            return fromEnv
        }
        switch self {
        case .canary:
            return "pk_test_c3BsZW5kaWQtbG9uZ2hvcm4tOTkuY2xlcmsuYWNjb3VudHMuZGV2JA"
        case .production:
            return ""
        }
    }

    public var apnsEnvironment: String {
        #if DEBUG
        return "sandbox"
        #else
        return "production"
        #endif
    }

    public static var defaultEnvironment: HivraEnvironment {
        #if DEBUG
        return .canary
        #else
        return .production
        #endif
    }
}

/// Constants shared across StoreKit 2, Apple IAP verification, and legal links.
public enum HivraConstants {
    public static let bundleIdentifier = "cloud.hivra.app"
    public static let urlScheme = "hivra"

    public static let proMonthlyProductID = "cloud.hivra.pro.monthly"
    public static let proYearlyProductID = "cloud.hivra.pro.yearly"
    public static let powerMonthlyProductID = "cloud.hivra.power.monthly"
    public static let powerYearlyProductID = "cloud.hivra.power.yearly"

    public static let allSubscriptionProductIDs: [String] = [
        proMonthlyProductID,
        proYearlyProductID,
        powerMonthlyProductID,
        powerYearlyProductID,
    ]

    public static let privacyPolicyURL = URL(string: "https://hivra.cloud/privacy")!
    public static let appleStandardEULAURL = URL(string: "https://www.apple.com/legal/internet-services/itunes/dev/stdeula/")!
    public static let manageAppleSubscriptionsURL = URL(string: "https://apps.apple.com/account/subscriptions")!
    public static let accountDeleteConfirmToken = "DELETE_MY_ACCOUNT"
}
