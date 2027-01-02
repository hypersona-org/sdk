package org.hypersona.client

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlin.io.encoding.Base64

/** The tokens of one connection. They are never printed: [toString] names the class only. */
@Serializable
internal class Tokens(val access: String, val refresh: String?, val expiresAt: Long?) {
    fun expiresWithin(millis: Long, now: Long): Boolean = expiresAt != null && expiresAt - millis <= now

    override fun toString(): String = "Tokens"
}

/** Who an ID token names, and the persona's name when it gives one. */
internal class Persona(val subject: String, val name: String?)

private const val PERSONA_NAME = "https://hypersona.org/ns/claims#persona_name"

/** The name the claim had before. A server gives this one alone when it does not know the new one. */
private const val EARLIER_PERSONA_NAME = "https://hypersona.app/ns/claims#persona_name"
private const val MAX_NAME_LENGTH = 200

/** A subject that names a person and not a persona: its `name` is that person's. */
private val PERSON = Regex("""/cid/o/[^/?#]+$""")
private val ERROR_CODE = Regex("""[A-Za-z0-9_.-]{1,64}""")
private val BASE64_URL = Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT_OPTIONAL)

internal fun base64Url(bytes: ByteArray): String =
    Base64.UrlSafe.withPadding(Base64.PaddingOption.ABSENT).encode(bytes)

/** An error code from outside, or `server_error` when it is not one: it ends up in a message. */
internal fun safeCode(value: String?): String = value?.takeIf(ERROR_CODE::matches) ?: ErrorCodes.SERVER_ERROR

/** The token endpoint's answer, checked to carry a Bearer token. */
internal fun tokenAnswer(answer: Answer): JsonObject {
    val payload = answer.json
    if (!answer.ok) {
        val code = safeCode(payload?.text("error"))
        throw HypersonaException(code, "The server refused the token request ($code, HTTP ${answer.status})", answer.status)
    }
    if (payload?.text("access_token") == null || !payload.text("token_type").equals("Bearer", ignoreCase = true)) {
        throw invalidResponse("The token response has no Bearer access token")
    }
    return payload
}

internal fun tokensOf(payload: JsonObject, now: Long): Tokens {
    val lifetime = (payload["expires_in"] as? JsonPrimitive)?.doubleOrNull?.takeIf { it > 0 }
    return Tokens(
        access = payload.text("access_token") ?: throw invalidResponse("The token response has no Bearer access token"),
        refresh = payload.text("refresh_token"),
        expiresAt = lifetime?.let { now + (it * 1000).toLong() },
    )
}

/**
 * Reads the ID token of a code exchange. It came straight from the token endpoint over TLS, so its signature is not
 * checked (OpenID Connect Core 3.1.3.7); its issuer, audience and nonce are.
 */
internal fun personaOf(payload: JsonObject, issuer: String, clientId: String, nonce: String): Persona {
    val claims = payload.text("id_token")?.let(::claimsOf) ?: throw invalidResponse("The token response has no ID token")
    if (claims.text("nonce") != nonce) throw invalidResponse("The ID token nonce does not match")
    val audience = when (val aud = claims["aud"]) {
        is JsonArray -> aud.mapNotNull { it.text() }
        else -> listOfNotNull(aud?.text())
    }
    if (claims.text("iss")?.trimEnd('/') != issuer.trimEnd('/') || clientId !in audience) {
        throw invalidResponse("The ID token is not from this server for this app")
    }
    val subject = claims.text("sub") ?: throw invalidResponse("The ID token names no subject")
    // The claim decides even when it holds no name to show: `name` is then the person's own.
    val given = when {
        PERSONA_NAME in claims -> claims.text(PERSONA_NAME)
        EARLIER_PERSONA_NAME in claims -> claims.text(EARLIER_PERSONA_NAME)
        PERSON.containsMatchIn(subject) -> null
        else -> claims.text("name")
    }
    return Persona(subject, given?.trim()?.takeIf { it.isNotEmpty() && it.length <= MAX_NAME_LENGTH })
}

private fun claimsOf(idToken: String): JsonObject? {
    val part = idToken.split('.').getOrNull(1) ?: return null
    return try {
        jsonObject(BASE64_URL.decode(part).decodeToString())
    } catch (_: IllegalArgumentException) {
        null
    }
}

/**
 * The storage a token is for (RFC 9396 section 7): the one location its `persona-data` objects name, the persona's
 * root `{base}/p/{personaId}/`, with `storage` under it. Null when the answer names none. Anything else than one
 * folder on the issuer's origin is refused, so a token is never pointed at another party.
 */
internal fun storageOf(payload: JsonObject, issuer: Address): String? {
    val granted = (payload["authorization_details"] as? JsonArray).orEmpty()
        .filterIsInstance<JsonObject>()
        .filter { it.text("type") in setOf(PERSONA_DATA, EARLIER_PERSONA_DATA) }
    if (granted.isEmpty()) return null
    val root = granted
        .map { (it["locations"] as? JsonArray)?.singleOrNull()?.text() }
        .distinct()
        .singleOrNull()
        ?.let(Address::parse)
    if (root == null || root.origin != issuer.origin || root.hasQueryOrFragment || !root.text.endsWith("/")) {
        throw invalidResponse("The token response does not name one storage on this server")
    }
    return "${root.text}storage"
}

internal fun invalidResponse(message: String): HypersonaException =
    HypersonaException(ErrorCodes.INVALID_RESPONSE, message)
