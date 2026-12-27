package org.hypersona.client

import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.engine.okhttp.OkHttp
import java.security.MessageDigest
import java.security.SecureRandom

internal actual fun sha256(bytes: ByteArray): ByteArray = MessageDigest.getInstance("SHA-256").digest(bytes)

internal actual fun secureRandom(size: Int): ByteArray = ByteArray(size).also { SecureRandom().nextBytes(it) }

/** OkHttp keeps no cookies and no cache unless it is given a place for them. */
internal actual fun systemHttpEngine(): HttpClientEngine = OkHttp.create()
