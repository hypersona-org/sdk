@file:OptIn(ExperimentalForeignApi::class)

package org.hypersona.client

import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.engine.darwin.Darwin
import kotlinx.cinterop.ExperimentalForeignApi
import kotlinx.cinterop.addressOf
import kotlinx.cinterop.convert
import kotlinx.cinterop.usePinned
import platform.CoreCrypto.CC_SHA256
import platform.CoreCrypto.CC_SHA256_DIGEST_LENGTH
import platform.Security.SecRandomCopyBytes
import platform.Security.errSecSuccess
import platform.Security.kSecRandomDefault

internal actual fun sha256(bytes: ByteArray): ByteArray {
    val digest = UByteArray(CC_SHA256_DIGEST_LENGTH)
    digest.usePinned { out ->
        // An empty array has no first element to point at.
        if (bytes.isEmpty()) {
            CC_SHA256(null, 0.convert(), out.addressOf(0))
        } else {
            bytes.usePinned { CC_SHA256(it.addressOf(0), bytes.size.convert(), out.addressOf(0)) }
        }
    }
    return digest.toByteArray()
}

internal actual fun secureRandom(size: Int): ByteArray {
    val bytes = ByteArray(size)
    if (size == 0) return bytes
    val status = bytes.usePinned { SecRandomCopyBytes(kSecRandomDefault, size.convert(), it.addressOf(0)) }
    check(status == errSecSuccess) { "The system gave no random bytes" }
    return bytes
}

/** The shared URL session keeps cookies and a disk cache by default; answers here hold tokens and personal data. */
internal actual fun systemHttpEngine(): HttpClientEngine = Darwin.create {
    configureSession {
        setHTTPCookieStorage(null)
        setURLCache(null)
        setURLCredentialStorage(null)
    }
}
