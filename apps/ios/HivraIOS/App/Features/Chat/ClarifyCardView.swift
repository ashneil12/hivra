import HivraIOSCore
import SwiftUI

struct ClarifyCardView: View {
    @Environment(\.colorScheme) private var scheme
    let prompt: ClarifyPrompt
    let onSubmit: ([String: String]) -> Void
    let onCancel: () -> Void

    @State private var answers: [String: String] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 14) {
            HStack(spacing: 8) {
                Image(systemName: "questionmark.bubble.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(HivraTheme.crimson(for: scheme))
                EditorialEyebrow(text: "Quick question")
                Spacer()
            }

            ForEach(prompt.questions) { question in
                VStack(alignment: .leading, spacing: 8) {
                    Text(question.question)
                        .font(.system(size: 15, weight: .medium))
                        .foregroundStyle(HivraTheme.foreground(for: scheme))
                        .fixedSize(horizontal: false, vertical: true)

                    if !question.choices.isEmpty {
                        VStack(spacing: 6) {
                            ForEach(question.choices, id: \.self) { option in
                                let selected = answers[question.qid] == option
                                Button {
                                    HivraHaptics.light()
                                    answers[question.qid] = option
                                } label: {
                                    HStack {
                                        Text(option)
                                            .font(.system(size: 14, weight: selected ? .semibold : .regular))
                                            .foregroundStyle(HivraTheme.foreground(for: scheme))
                                        Spacer()
                                        Image(systemName: selected ? "checkmark.circle.fill" : "circle")
                                            .foregroundStyle(selected ? HivraTheme.crimson(for: scheme) : HivraTheme.muted(for: scheme))
                                    }
                                    .padding(.horizontal, 12)
                                    .frame(minHeight: 44)
                                    .background(
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .fill(selected ? HivraTheme.crimson(for: scheme).opacity(0.08) : HivraTheme.surface(for: scheme))
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                                            .stroke(selected ? HivraTheme.crimson(for: scheme) : HivraTheme.border(for: scheme), lineWidth: 1)
                                    )
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    } else {
                        TextField(
                            "Type your answer…",
                            text: Binding(
                                get: { answers[question.qid] ?? "" },
                                set: { answers[question.qid] = $0 }
                            )
                        )
                        .padding(12)
                        .background(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .fill(HivraTheme.surface(for: scheme))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(HivraTheme.border(for: scheme), lineWidth: 1)
                        )
                    }
                }
            }

            HStack(spacing: 10) {
                Button("Skip") {
                    onCancel()
                }
                .buttonStyle(HivraSecondaryButtonStyle())

                Button("Send Answer") {
                    HivraHaptics.medium()
                    onSubmit(answers)
                }
                .buttonStyle(HivraPrimaryButtonStyle())
                .disabled(!allAnswered)
            }
        }
        .hivraCard(padding: 14, highlighted: true)
    }

    private var allAnswered: Bool {
        prompt.questions.allSatisfy { q in
            !(answers[q.qid] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
    }
}
