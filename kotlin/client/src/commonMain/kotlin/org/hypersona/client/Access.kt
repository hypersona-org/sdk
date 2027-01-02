package org.hypersona.client

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.put

/** What an app may do with a kind of data. */
public enum class Action(internal val wire: String) {
    READ("read"),
    CREATE("create"),
    MODIFY("modify"),
    DELETE("delete"),
    DISCOVER("discover"),
}

/**
 * What an app asks for. The person sees it on the approval page and decides: asking gives nothing.
 *
 * @property shapes the kinds, as shape addresses from ShapeHub.
 * @property actions what the app wants to do with each of them.
 * @property purpose why, in words for the person. The page shows one purpose for the whole request.
 */
public class AccessRequest(
    public val shapes: List<String>,
    public val actions: Set<Action>,
    public val purpose: String? = null,
)

internal const val PERSONA_DATA = "https://hypersona.org/ns/rar#persona-data"

/** The name the type had before. A server that does not list the new one reads only this. */
internal const val EARLIER_PERSONA_DATA = "https://hypersona.app/ns/rar#persona-data"

/** The `authorization_details` (RFC 9396) that ask for [access], as objects of [type]. */
internal fun authorizationDetails(access: List<AccessRequest>, type: String): JsonArray = buildJsonArray {
    access.forEach { request ->
        addJsonObject {
            put("type", type)
            put("datatypes", JsonArray(request.shapes.map(::JsonPrimitive)))
            put("actions", JsonArray(request.actions.sorted().map { JsonPrimitive(it.wire) }))
            request.purpose?.let { put("purpose", it) }
        }
    }
}
