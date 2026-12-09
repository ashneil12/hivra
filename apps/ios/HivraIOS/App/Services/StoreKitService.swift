import Foundation
import HivraIOSCore
import StoreKit
import UIKit

@Observable
@MainActor
final class StoreKitService {
    private(set) var products: [Product] = []
    private(set) var isLoadingProducts = false
    private(set) var isPurchasing = false
    private(set) var lastError: String?

    private var updatesTask: Task<Void, Never>?

    func startListening(apiClient: HivraAPIClient, onEntitlementUpdated: @escaping @MainActor () async -> Void) {
        updatesTask?.cancel()
        updatesTask = Task {
            for await verification in Transaction.updates {
                guard case .verified(let transaction) = verification else { continue }
                guard HivraConstants.allSubscriptionProductIDs.contains(transaction.productID) else {
                    await transaction.finish()
                    continue
                }
                let isInactive = transaction.revocationDate != nil ||
                    (transaction.expirationDate.map { $0 <= Date() } ?? false)
                if isInactive {
                    await transaction.finish()
                    await onEntitlementUpdated()
                    continue
                }
                let jws = verification.jwsRepresentation
                do {
                    _ = try await apiClient.attachAppleIAP(signedTransaction: jws)
                    await transaction.finish()
                    await onEntitlementUpdated()
                } catch let apiError as HivraAPIError {
                    switch apiError {
                    case .badRequest:
                        await transaction.finish()
                    case .serverError(let code, _) where code == 400 || code == 422:
                        await transaction.finish()
                    default:
                        self.lastError = apiError.localizedDescription
                    }
                } catch {
                    self.lastError = error.localizedDescription
                }
            }
        }
    }

    func stopListening() {
        updatesTask?.cancel()
        updatesTask = nil
    }

    func loadProducts() async {
        guard !isLoadingProducts else { return }
        isLoadingProducts = true
        lastError = nil
        defer { isLoadingProducts = false }

        do {
            let loaded = try await Product.products(for: HivraConstants.allSubscriptionProductIDs)
            self.products = loaded.sorted { $0.price < $1.price }
            if loaded.isEmpty {
                self.lastError = "App Store plans are not available right now. Tap Retry to try again."
            }
        } catch {
            self.lastError = "Could not load App Store plans right now."
        }
    }

    func product(for id: String) -> Product? {
        products.first { $0.id == id }
    }

    /// Purchases a StoreKit 2 subscription and server-verifies its JWS via `POST /api/mobile/iap/attach`.
    func purchase(
        _ product: Product,
        apiClient: HivraAPIClient
    ) async -> Bool {
        guard !isPurchasing else { return false }
        isPurchasing = true
        lastError = nil
        defer { isPurchasing = false }

        do {
            let result = try await product.purchase()
            switch result {
            case .success(let verification):
                switch verification {
                case .verified(let transaction):
                    let jws = verification.jwsRepresentation
                    do {
                        _ = try await apiClient.attachAppleIAP(signedTransaction: jws)
                        await transaction.finish()
                        HivraHaptics.success()
                        return true
                    } catch {
                        // Do NOT finish if server could not confirm yet — StoreKit will redeliver on next launch.
                        lastError = error.localizedDescription
                        return false
                    }
                case .unverified:
                    lastError = "Apple could not verify this purchase. Please try again."
                    return false
                }
            case .userCancelled:
                return false
            case .pending:
                lastError = "Purchase is pending approval. Your plan will activate once Apple completes it."
                return false
            @unknown default:
                return false
            }
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    /// Restores App Store purchases and attaches any active verified JWS to the current Hivra account.
    func restorePurchases(apiClient: HivraAPIClient) async -> Bool {
        guard !isPurchasing else { return false }
        isPurchasing = true
        lastError = nil
        defer { isPurchasing = false }

        do {
            try await AppStore.sync()
            var attachedAny = false
            var lastAttachError: String?
            for await verification in Transaction.currentEntitlements {
                guard case .verified(let transaction) = verification else { continue }
                guard HivraConstants.allSubscriptionProductIDs.contains(transaction.productID) else { continue }
                if transaction.revocationDate != nil { continue }
                if let exp = transaction.expirationDate, exp <= Date() { continue }
                do {
                    _ = try await apiClient.attachAppleIAP(signedTransaction: verification.jwsRepresentation)
                    attachedAny = true
                } catch {
                    lastAttachError = error.localizedDescription
                }
            }
            if attachedAny {
                HivraHaptics.success()
            } else {
                lastError = lastAttachError ?? "No active Hivra App Store subscription was found on this Apple ID."
            }
            return attachedAny
        } catch {
            lastError = error.localizedDescription
            return false
        }
    }

    func openManageSubscriptions() async {
        if let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene {
            do {
                try await AppStore.showManageSubscriptions(in: scene)
                return
            } catch {
                // Fall back to the universal Apple subscriptions link.
            }
        }
        await UIApplication.shared.open(HivraConstants.manageAppleSubscriptionsURL)
    }
}
