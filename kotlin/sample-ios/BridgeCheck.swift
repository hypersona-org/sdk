import Foundation
import Hypersona

// Run on the simulator by check.sh: a Swift `await` on the library gives its answer or its error, on a system that has
// the library's own HTTP stack, random source and store.

/// A store written in Swift, as an app writes one for the Keychain.
final class SwiftStore: SessionStore {
    private(set) var record: String?

    func read() -> String? { record }
    func write(record: String) { self.record = record }
    func clear() { record = nil }
}

func client(issuer: String) -> HypersonaClient {
    HypersonaClient(
        config: HypersonaConfig(
            issuer: issuer,
            clientId: "https://app.hypersona.org/clients/example/todos",
            redirectUri: "org.hypersona.app.example.todos:/callback",
            access: [Todos.companion.access(purpose: nil)]
        ),
        store: SwiftStore()
    )
}

func code(of call: () async throws -> Any?) async -> String {
    do {
        _ = try await call()
        return "no error"
    } catch {
        return ((error as NSError).kotlinException as? HypersonaException)?.code ?? "another error: \(error)"
    }
}

func expect(_ found: String, _ wanted: String, _ what: String) {
    print("\(found == wanted ? "ok" : "FAILED"): \(what): \(found)")
    if found != wanted { exit(1) }
}

let offline = client(issuer: "http://127.0.0.1:9")
expect(await code { try await offline.session.start() }, ErrorCodes.shared.UNREACHABLE, "no server")
expect(await code { try await offline.todos.create(name: "Water the plants") }, ErrorCodes.shared.LOGIN_REQUIRED, "nobody signed in")
let unsafe = client(issuer: "http://example.org")
expect(await code { try await unsafe.session.start() }, ErrorCodes.shared.INVALID_REQUEST, "an address without https")
