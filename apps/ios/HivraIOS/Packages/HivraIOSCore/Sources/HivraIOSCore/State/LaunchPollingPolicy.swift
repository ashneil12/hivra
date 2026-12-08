import Foundation

/// Honest observed provisioning stage derived strictly from server status (never fake percentages).
public enum ProvisioningStage: Equatable, Sendable {
    case requested
    case provisioning
    case warmingChat
    case ready
    case failed(String)

    public var headline: String {
        switch self {
        case .requested: "Starting setup"
        case .provisioning: "Setting up private workspace"
        case .warmingChat: "Opening live chat"
        case .ready: "Ready to talk"
        case .failed: "Setup needs attention"
        }
    }

    public var detail: String {
        switch self {
        case .requested:
            "Your specialist has been requested and is queued for setup."
        case .provisioning:
            "This usually takes 2–4 minutes. You can close the app and we'll notify you the moment they're ready."
        case .warmingChat:
            "Your specialist is online and finishing their chat connection."
        case .ready:
            "Everything is live. Opening your conversation now."
        case .failed(let reason):
            reason
        }
    }
}

public enum LaunchPollingPolicy {
    public static func stage(for instance: AgentInstanceSummary?) -> ProvisioningStage {
        guard let instance else { return .requested }
        switch instance.status.lowercased() {
        case "running":
            return .ready
        case "provisioning", "redeploying", "starting":
            return .provisioning
        case "error", "failed":
            return .failed(instance.failureAlert?.message ?? "Setup could not finish. Please try again.")
        case "stopped", "paused", "deleted", "scheduled_for_deletion":
            return .failed(instance.failureAlert?.message ?? "Setup stopped before your specialist became ready (status: \(instance.status)).")
        default:
            return .provisioning
        }
    }

    public static func clampedPollIntervalSeconds(retryAfterMs: Int) -> TimeInterval {
        let seconds = Double(retryAfterMs) / 1000.0
        return min(max(seconds, 3.0), 15.0)
    }
}
