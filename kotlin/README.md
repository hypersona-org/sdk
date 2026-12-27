# Hypersona for Android and iPhone

The Kotlin client for [Hypersona](https://hypersona.org/), one codebase for both phones (Kotlin Multiplatform). An app signs a person in with Hypersona and keeps its data in that person's own storage. This is the first part: sign-in, and creating, reading, changing and deleting a to-do. **It is not published yet.** The TypeScript SDK beside it has its own version and release.

## Use it

```kotlin
val hypersona = HypersonaClient(
    HypersonaConfig(
        issuer = "https://app.hypersona.org",
        clientId = "https://app.hypersona.org/clients/example/todos",
        redirectUri = "org.hypersona.app.example.todos:/callback",
        access = listOf(Todos.access("Shows and changes your to-dos")),
    ),
    store,
)

val address = hypersona.session.start()     // open it in the system's sign-in browser
hypersona.session.complete(callback)        // the address the browser returned to

val todo = hypersona.todos.create("Water the plants")
val done = hypersona.todos.update(todo, todo.name, done = true)
hypersona.todos.delete(done)
```

From Swift the same calls are `try await`. Complete apps: [Android](sample-android/src/main/kotlin/org/hypersona/sample/TodoActivity.kt) and [iPhone](sample-ios/TodoSample.swift).

What the client takes care of:

- **Sign-in.** The request goes straight to the server (PAR, with PKCE), so the address in the browser holds the client id and a reference only. The callback must carry this sign-in's `state` and name this server.
- **Tokens.** The app never sees one. An access token is refreshed a minute before it lapses, once for all requests that wait for it, and a screen that closes does not lose the next refresh token or stop a sign-out. Tokens go to the person's own storage on the Hypersona server and nowhere else, and no redirect is followed.
- **Changes by others.** `update` and `delete` fail with `ErrorCodes.CHANGED` when the to-do changed since it was read. `update` keeps the fields another app wrote. Only when `done` changes does it also set or remove `endTime` and remove `status` and `statusGroup`, which would say otherwise.
- **Errors.** Every call throws `HypersonaException` with a `code`, and the server's own sentence as its message where the server gave one.

What it does not do yet:

- It has no Keychain or Keystore store. `SessionStore` is the interface for one; `InMemorySessionStore` forgets the session when the app closes.
- It does not open the browser. The samples show how.
- It knows the to-do kind only, and reads a to-do only when its JSON-LD uses the kind's own short names. Another form fails with `ErrorCodes.UNREADABLE`.
- It needs a network. Offline sync comes later.

The server accepts a redirect address in an app's own scheme only from the release that holds that change.

## Work on it

You need JDK 21 and the Android SDK, and a Mac with Xcode for the iPhone part.

```shell
./gradlew :client:testAndroidHostTest        # the shared tests on the JVM, the quickest
./gradlew :client:phoneAndroidDeviceTest     # the same tests on an Android 15 emulator
./gradlew :client:iosSimulatorArm64Test      # the same tests on the iPhone simulator (Mac)
./gradlew :sample-android:assembleRelease    # the Android sample
sample-ios/check.sh                          # the Swift sample, await from Swift, and the size (Mac)
```

On Linux, `./gradlew :client:compileKotlinIosArm64` still type-checks the iPhone code. CI runs all of these except the first in [kotlin.yml](../.github/workflows/kotlin.yml), and the first for SonarQube Cloud in [sonar.yml](../.github/workflows/sonar.yml). The tests use a fake server in memory, so they say nothing about the real one.

`gradle/verification-metadata.xml` pins a checksum for every library and plugin, so a changed or unlisted file fails the build. After a dependency change, refresh it with an empty Gradle cache and read the diff:

```shell
GRADLE_USER_HOME="$(mktemp -d)" ./gradlew --write-verification-metadata sha256 :client:createAndroidHostTestCoverageReport \
  :client:compileTestKotlinIosSimulatorArm64 :client:assembleAndroidDeviceTest :sample-android:assembleRelease
```

A run on Linux leaves out two files a Mac uses, the `macos-aarch64` archive of `kotlin-native-prebuilt` and the `osx` jar of `aapt2`. Add their checksums by hand when those versions change.

A commit that touches only `kotlin/` stays out of the TypeScript release (`exclude-paths` in `release-please-config.json`). One that touches other files too needs a type that makes no release, such as `chore(kotlin):`.

## The bridge to Swift

The iPhone framework uses Kotlin's Objective-C bridge, not the newer Swift export.

| | Objective-C bridge (used) | Swift export |
| --- | --- | --- |
| State in Kotlin 2.5 | Stable | Beta |
| Oldest iOS | 15 | 18 |
| `suspend` functions | `try await` in Swift | `try await` in Swift |

The price is less natural Swift in places: `Todos.companion.access(...)`, no default arguments, and errors that arrive as `NSError` with the `HypersonaException` in `kotlinException`. Look again when Swift export is stable and iOS 18 is old enough to require. The iPhone sample needs iOS 16.4, for SwiftUI's sign-in browser. Android needs version 8 (API level 26).
