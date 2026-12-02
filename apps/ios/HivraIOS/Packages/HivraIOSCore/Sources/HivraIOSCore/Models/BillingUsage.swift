import Foundation

/// Subscription and plan summary returned by `GET /api/billing/usage`.
public struct BillingPlanInfo: Codable, Sendable, Hashable {
    public let key: String?
    public let name: String?
    public let source: String?
    public let status: String?
    public let currentPeriodEnd: String?
    public let canChangePlanInPlace: Bool?

    public init(
        key: String? = nil,
        name: String? = nil,
        source: String? = nil,
        status: String? = nil,
        currentPeriodEnd: String? = nil,
        canChangePlanInPlace: Bool? = nil
    ) {
        self.key = key
        self.name = name
        self.source = source
        self.status = status
        self.currentPeriodEnd = currentPeriodEnd
        self.canChangePlanInPlace = canChangePlanInPlace
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: DynamicCodingKey.self)
        key = container.decodeString(forKeys: ["key", "plan"])
        name = container.decodeString(forKeys: ["name"])
        source = container.decodeString(forKeys: ["source"])
        status = container.decodeString(forKeys: ["status"])
        currentPeriodEnd = container.decodeString(forKeys: ["currentPeriodEnd", "current_period_end"])
        canChangePlanInPlace = container.decodeBool(forKeys: ["canChangePlanInPlace"])
    }
}

public struct BillingUsageSnapshot: Codable, Sendable, Hashable {
    public let subscribed: Bool
    public let plan: BillingPlanInfo?

    public init(subscribed: Bool, plan: BillingPlanInfo?) {
        self.subscribed = subscribed
        self.plan = plan
    }

    /// Mirrors `POST /api/mobile/launch` entitlement gate: paid, non-free, non-trialing.
    public var canLaunchMobileSpecialist: Bool {
        guard subscribed, let plan else { return false }
        let key = (plan.key ?? "").lowercased()
        let status = (plan.status ?? "").lowercased()
        return !key.isEmpty && key != "free" && status != "trialing"
    }

    public var isAppleManagedSubscription: Bool {
        plan?.source?.lowercased() == "apple_iap"
    }

    public var displayPlanName: String {
        if let name = plan?.name, !name.isEmpty { return name }
        switch (plan?.key ?? "").lowercased() {
        case "operator": return "Pro"
        case "fleet": return "Power"
        case "free": return "Free"
        default: return subscribed ? "Active Plan" : "No Plan"
        }
    }
}

public struct AppleIAPAttachResponse: Codable, Sendable {
    public let attached: Bool
    public let action: String?
}

public struct DeleteAccountResponse: Codable, Sendable {
    public let accountDeleted: Bool
    public let deletedInstanceCount: Int?
    public let note: String?
}
