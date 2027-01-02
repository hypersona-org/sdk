package org.hypersona.client

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull

/** The authorization server, from its metadata (RFC 8414). Every address in it is on the issuer's own origin. */
@Serializable
internal class Issuer(
    val issuer: String,
    val authorizationEndpoint: String,
    val tokenEndpoint: String,
    val pushEndpoint: String,
    val revocationEndpoint: String? = null,
    /** RFC 9207: the server says it names itself in every callback. */
    val namesItself: Boolean = false,
    /** The name this server knows the type of a request for a persona's data by. */
    val personaData: String = EARLIER_PERSONA_DATA,
) {
    /** Whether this is the server of [configured], so that what a store kept is never sent anywhere else. */
    fun belongsTo(configured: Address): Boolean =
        issuer.trimEnd('/') == configured.text.trimEnd('/') &&
            listOfNotNull(authorizationEndpoint, tokenEndpoint, pushEndpoint, revocationEndpoint)
                .all { Address.parse(it)?.origin == configured.origin }
}

internal suspend fun Http.discover(configured: Address): Issuer {
    val path = configured.path.trimEnd('/')
    val candidates = listOf(
        "${configured.base}/.well-known/oauth-authorization-server$path",
        "${configured.text.trimEnd('/')}/.well-known/openid-configuration",
    )
    for (candidate in candidates) {
        val answer = getJson(Address.parse(candidate) ?: continue)
        val metadata = answer.json
        if (answer.ok && metadata != null) return issuerOf(metadata, configured)
    }
    throw discoveryFailed("The server's sign-in metadata is not available")
}

private fun issuerOf(metadata: JsonObject, configured: Address): Issuer {
    if (!metadata.lists("code_challenge_methods_supported", "S256")) {
        throw discoveryFailed("The server does not offer PKCE with S256")
    }
    val found = Issuer(
        issuer = metadata.required("issuer"),
        authorizationEndpoint = metadata.required("authorization_endpoint"),
        tokenEndpoint = metadata.required("token_endpoint"),
        pushEndpoint = metadata.required("pushed_authorization_request_endpoint"),
        revocationEndpoint = metadata.text("revocation_endpoint"),
        namesItself = (metadata["authorization_response_iss_parameter_supported"] as? JsonPrimitive)?.booleanOrNull == true,
        personaData = if (metadata.lists("authorization_details_types_supported", PERSONA_DATA)) PERSONA_DATA else EARLIER_PERSONA_DATA,
    )
    if (!found.belongsTo(configured)) {
        throw discoveryFailed("The sign-in metadata belongs to another server")
    }
    return found
}

private fun JsonObject.lists(name: String, value: String): Boolean =
    (this[name] as? JsonArray)?.contains(JsonPrimitive(value)) == true

private fun JsonObject.required(name: String): String =
    text(name) ?: throw discoveryFailed("The sign-in metadata has no $name")

internal fun discoveryFailed(message: String): HypersonaException =
    HypersonaException(ErrorCodes.DISCOVERY_FAILED, message)
