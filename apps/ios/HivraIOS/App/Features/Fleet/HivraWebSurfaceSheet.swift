import SafariServices
import SwiftUI

struct SafariWebSheet: UIViewControllerRepresentable {
    let url: URL

    func makeUIViewController(context: Context) -> SFSafariViewController {
        let controller = SFSafariViewController(url: url)
        controller.dismissButtonStyle = .close
        return controller
    }

    func updateUIViewController(_ uiViewController: SFSafariViewController, context: Context) {}
}

struct WebSurfaceTarget: Identifiable, Hashable {
    let id = UUID()
    let url: URL
}
