import AuthenticationServices
import Hypersona
import SwiftUI

/// A small to-do app that shows the client library at work: sign in, then add, tick off and delete one to-do.
@main
struct TodoSample: App {
    var body: some Scene {
        WindowGroup { TodoView() }
    }
}

private let redirectScheme = "org.hypersona.app.example.todos"

private let hypersona = HypersonaClient(
    config: HypersonaConfig(
        issuer: "https://app.hypersona.org",
        clientId: "https://app.hypersona.org/clients/example/todos",
        redirectUri: "\(redirectScheme):/callback",
        access: [Todos.companion.access(purpose: "Shows and changes your to-dos")]
    ),
    // A real app keeps the session in the Keychain.
    store: InMemorySessionStore()
)

struct TodoView: View {
    @Environment(\.webAuthenticationSession) private var browser
    @State private var status = "Not connected"
    @State private var todo: Todo?

    var body: some View {
        VStack(spacing: 16) {
            Text(status)
            Button("Connect with Hypersona") { run(signIn) }
            Button("Add “Water the plants”") {
                run { show(try await hypersona.todos.create(name: "Water the plants")) }
            }
            if let todo {
                Button("Mark it done") {
                    run { show(try await hypersona.todos.update(todo: todo, name: todo.name, done: true)) }
                }
                Button("Delete it", role: .destructive) {
                    run {
                        try await hypersona.todos.delete(todo: todo)
                        self.todo = nil
                        status = "Deleted"
                    }
                }
            }
        }
        .padding()
    }

    private func signIn() async throws {
        guard let address = URL(string: try await hypersona.session.start()) else { return }
        let callback = try await browser.authenticate(using: address, callbackURLScheme: redirectScheme)
        let connection = try await hypersona.session.complete(callback: callback.absoluteString)
        status = "Connected to \(connection.name ?? "your storage")"
    }

    private func show(_ next: Todo) {
        todo = next
        status = "\(next.name): \(next.isDone ? "done" : "open")"
    }

    /// Runs a call to Hypersona and shows what went wrong, in the server's own words.
    private func run(_ action: @escaping @MainActor () async throws -> Void) {
        Task { @MainActor in
            do {
                try await action()
            } catch {
                status = error.localizedDescription
            }
        }
    }
}
