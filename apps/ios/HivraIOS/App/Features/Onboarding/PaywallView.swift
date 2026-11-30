import HivraIOSCore
import StoreKit
import SwiftUI

struct PaywallView: View {
    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss
    @Environment(AppState.self) private var appState

    let specialistName: String?
    let onSubscribed: () -> Void

    @State private var billingCadence: Cadence = .monthly
    @State private var selectedTier: Tier = .pro

    enum Cadence: String, CaseIterable, Identifiable {
        case monthly = "Monthly"
        case yearly = "Yearly"
        var id: String { rawValue }
    }

    enum Tier: String, CaseIterable, Identifiable {
        case pro
        case power
        var id: String { rawValue }

        var title: String {
            switch self {
            case .pro: "Hivra Pro"
            case .power: "Hivra Power"
            }
        }

        var summary: String {
            switch self {
            case .pro: "1 always-on AI specialist with private workspace, live chat, and push alerts."
            case .power: "Up to 5 always-on specialists working in parallel across your whole week."
            }
        }

        func productID(for cadence: Cadence) -> String {
            switch (self, cadence) {
            case (.pro, .monthly): HivraConstants.proMonthlyProductID
            case (.pro, .yearly): HivraConstants.proYearlyProductID
            case (.power, .monthly): HivraConstants.powerMonthlyProductID
            case (.power, .yearly): HivraConstants.powerYearlyProductID
            }
        }
    }

    private var activeProduct: Product? {
        appState.storeKit.product(for: selectedTier.productID(for: billingCadence))
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 20) {
                    EditorialHeader(
                        eyebrow: "Always-on specialists",
                        title: specialistName.map { "Bring \($0) online" } ?? "Choose your Hivra plan",
                        subtitle: "Every specialist runs in their own private workspace and stays awake even when your phone is locked."
                    )

                    if let error = appState.storeKit.lastError {
                        ErrorBanner(message: error)
                    }

                    Picker("Billing period", selection: $billingCadence) {
                        ForEach(Cadence.allCases) { cadence in
                            Text(cadence.rawValue).tag(cadence)
                        }
                    }
                    .pickerStyle(.segmented)

                    VStack(spacing: 12) {
                        ForEach(Tier.allCases) { tier in
                            planCard(for: tier)
                        }
                    }

                    Button {
                        guard let product = activeProduct else { return }
                        Task {
                            let ok = await appState.storeKit.purchase(product, apiClient: appState.apiClient)
                            if ok {
                                await appState.refreshBilling()
                                onSubscribed()
                                dismiss()
                            }
                        }
                    } label: {
                        if appState.storeKit.isPurchasing {
                            ProgressView().tint(HivraTheme.background(for: scheme))
                        } else if let product = activeProduct {
                            Text("Continue · \(product.displayPrice)/\(billingCadence == .monthly ? "mo" : "yr")")
                        } else {
                            Text("Loading App Store plans…")
                        }
                    }
                    .buttonStyle(HivraAccentButtonStyle())
                    .disabled(activeProduct == nil || appState.storeKit.isPurchasing)

                    Button("Restore Purchases") {
                        Task {
                            let ok = await appState.storeKit.restorePurchases(apiClient: appState.apiClient)
                            if ok {
                                await appState.refreshBilling()
                                onSubscribed()
                                dismiss()
                            }
                        }
                    }
                    .buttonStyle(HivraSecondaryButtonStyle())
                    .disabled(appState.storeKit.isPurchasing)

                    VStack(spacing: 8) {
                        Text("Subscriptions auto-renew through your Apple ID unless cancelled at least 24 hours before the end of the current period. Manage or cancel anytime in iOS Settings.")
                            .font(.system(size: 12))
                            .foregroundStyle(HivraTheme.muted(for: scheme))
                            .multilineTextAlignment(.center)

                        HStack(spacing: 18) {
                            Link("Privacy Policy", destination: HivraConstants.privacyPolicyURL)
                            Link("Terms of Use (EULA)", destination: HivraConstants.appleStandardEULAURL)
                        }
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(HivraTheme.secondary(for: scheme))
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 4)
                }
                .padding(20)
            }
            .background(HivraTheme.background(for: scheme).ignoresSafeArea())
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Close") { dismiss() }
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                }
            }
            .task {
                if appState.storeKit.products.isEmpty {
                    await appState.storeKit.loadProducts()
                }
            }
        }
    }

    private func planCard(for tier: Tier) -> some View {
        let product = appState.storeKit.product(for: tier.productID(for: billingCadence))
        let isSelected = selectedTier == tier

        return Button {
            HivraHaptics.light()
            selectedTier = tier
        } label: {
            VStack(alignment: .leading, spacing: 8) {
                HStack {
                    Text(tier.title)
                        .font(.system(size: 18, weight: .semibold))
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                    Spacer()
                    if let product {
                        Text(product.displayPrice)
                            .font(.system(size: 18, weight: .semibold, design: .monospaced))
                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                    } else {
                        ProgressView().scaleEffect(0.75)
                    }
                }
                Text(tier.summary)
                    .font(.system(size: 14))
                    .foregroundStyle(HivraTheme.secondary(for: scheme))
                    .multilineTextAlignment(.leading)

                if let intro = product?.subscription?.introductoryOffer {
                    Text("Includes \(intro.period.value)-\(intro.period.unit == .day ? "day" : "week") intro offer for eligible accounts")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(HivraTheme.crimson(for: scheme))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .hivraCard(padding: 16, highlighted: isSelected)
        }
        .buttonStyle(.plain)
    }
}
