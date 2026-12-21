package org.hypersona.client

import io.ktor.client.engine.HttpClientEngine

/** The SHA-256 digest of [bytes], from the system's own library. */
internal expect fun sha256(bytes: ByteArray): ByteArray

/** [size] bytes from the system's cryptographic random source. */
internal expect fun secureRandom(size: Int): ByteArray

/** The system's HTTP stack, with no cookies and no cache. */
internal expect fun systemHttpEngine(): HttpClientEngine
