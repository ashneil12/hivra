import Foundation

/// Safe deep-link destinations supported by `hivra://...` URLs and push taps.
public enum HivraDeepLink: Equatable, Sendable {
    case chat(instanceID: String)
    case approval(instanceID: String)
    case launch
}

public enum DeepLinkRouter {
    /// Strict character set for instance IDs (UUIDs and safe slug IDs; rejects traversal/queries).
    private static let allowedIDCharset = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_")

    public static func parse(_ url: URL) -> HivraDeepLink? {
        guard url.scheme?.lowercased() == HivraConstants.urlScheme,
              url.user == nil,
              url.password == nil,
              url.port == nil,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              !components.percentEncodedPath.contains("..") else { return nil }
        let host = (url.host ?? "").lowercased()
        let pathSegments = url.pathComponents.filter { $0 != "/" }

        switch host {
        case "chat":
            guard pathSegments.count == 1, isValidInstanceID(pathSegments[0]) else { return nil }
            return .chat(instanceID: pathSegments[0])
        case "approval":
            guard pathSegments.count == 1, isValidInstanceID(pathSegments[0]) else { return nil }
            return .approval(instanceID: pathSegments[0])
        case "launch":
            guard pathSegments.isEmpty else { return nil }
            return .launch
        default:
            return nil
        }
    }

    public static func parse(string: String) -> HivraDeepLink? {
        guard let url = URL(string: string.trimmingCharacters(in: .whitespacesAndNewlines)) else {
            return nil
        }
        return parse(url)
    }

    private static func isValidInstanceID(_ id: String) -> Bool {
        guard !id.isEmpty, id.count <= 128 else { return false }
        guard !id.contains("..") else { return false }
        return id.unicodeScalars.allSatisfy { allowedIDCharset.contains($0) }
    }
}
