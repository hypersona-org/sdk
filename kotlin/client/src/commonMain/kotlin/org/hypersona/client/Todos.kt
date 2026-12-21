package org.hypersona.client

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.coroutines.cancellation.CancellationException
import kotlin.time.Clock
import kotlin.time.Instant

/**
 * A to-do as it was read or written last. It does not change: [Todos.update] gives the next one.
 *
 * @property iri the document's address.
 */
public class Todo internal constructor(
    public val iri: String,
    internal val etag: String,
    internal val document: JsonObject,
) {
    public val name: String = document.text("name")
        ?: throw HypersonaException(ErrorCodes.UNREADABLE, "The to-do has no name")
    public val isDone: Boolean = document.text("actionStatus")?.removePrefix(SCHEMA_ORG) == COMPLETED

    /** When it was made, as an RFC 3339 date and time. */
    public val dateCreated: String? = document.text("dateCreated")

    /** When it was done, as an RFC 3339 date and time. */
    public val endTime: String? = document.text("endTime")
}

/** The person's to-dos, shared with every app they allow, such as Folio. */
public class Todos internal constructor(private val lws: Lws, private val config: HypersonaConfig, private val clock: Clock) {
    /** Stores a new to-do in the person's to-do folder. */
    @Throws(HypersonaException::class, CancellationException::class)
    public suspend fun create(name: String): Todo {
        val document = JsonObject(
            mapOf(
                "@context" to CONTEXT,
                "@id" to JsonPrimitive(""),
                "@type" to JsonPrimitive("Todo"),
                "name" to checkedName(name),
                "actionStatus" to JsonPrimitive(POTENTIAL),
                "dateCreated" to now(),
            ),
        )
        val stored = lws.create(SHAPE, document.toString())
        return Todo(stored.iri, stored.etag, document)
    }

    /** Reads the to-do at [iri]. It throws with [ErrorCodes.UNREADABLE] for a document that is no to-do it can read. */
    @Throws(HypersonaException::class, CancellationException::class)
    public suspend fun read(iri: String): Todo {
        val stored = lws.read(iri)
        val document = jsonObject(stored.body)?.takeIf(::isTodo)
            ?: throw HypersonaException(ErrorCodes.UNREADABLE, "The document is not a to-do this version can read")
        return Todo(stored.iri, stored.etag, document)
    }

    /**
     * Changes the name and whether it is done. Everything else in the document stays, also what another app wrote. It
     * throws with [ErrorCodes.CHANGED] when the to-do changed since [todo] was read, and then changes nothing.
     */
    @Throws(HypersonaException::class, CancellationException::class)
    public suspend fun update(todo: Todo, name: String, done: Boolean): Todo {
        val fields = todo.document.toMutableMap()
        fields["name"] = checkedName(name)
        if (done != todo.isDone) {
            fields["actionStatus"] = JsonPrimitive(if (done) COMPLETED else POTENTIAL)
            if (done) fields["endTime"] = now() else fields.remove("endTime")
            // Without a group of its own a to-do is in Not started or Done after its actionStatus.
            fields.remove("statusGroup")
            fields.remove("status")
        }
        val document = JsonObject(fields)
        val stored = lws.replace(todo.iri, todo.etag, document.toString())
        return Todo(stored.iri, stored.etag, document)
    }

    /** Deletes the to-do. It throws with [ErrorCodes.CHANGED] when it changed since [todo] was read. */
    @Throws(HypersonaException::class, CancellationException::class)
    public suspend fun delete(todo: Todo): Unit = lws.delete(todo.iri, todo.etag)

    private fun checkedName(name: String): JsonPrimitive {
        if (name.isBlank()) throw HypersonaException(ErrorCodes.INVALID_REQUEST, "A to-do needs a name")
        return JsonPrimitive(name)
    }

    /** Now, to the millisecond. */
    private fun now() = JsonPrimitive(Instant.fromEpochMilliseconds(clock.now().toEpochMilliseconds()).toString())

    /**
     * Whether the short names in [document] mean what they mean in a to-do. Any app may write the same to-do with other
     * names for its fields; this version reads the names of the shape's own context only.
     */
    private fun isTodo(document: JsonObject): Boolean {
        val type = document["@type"]
        val typed = type?.text() == "Todo" || (type as? JsonArray)?.contains(JsonPrimitive("Todo")) == true
        return typed && when (val context = document["@context"]) {
            is JsonObject -> context.meansTodo()
            else -> context?.text()?.let(::isTodoContext) == true
        }
    }

    private fun isTodoContext(address: String): Boolean {
        val host = CONTEXT_ADDRESS.matchEntire(address)?.groupValues?.get(1) ?: return false
        return host in OWN_HOSTS || Address.parse(host)?.origin == Address.parse(config.issuer)?.origin
    }

    public companion object {
        /** The to-do shape this version writes. */
        public const val SHAPE: String = "https://hypersona.org/shapehub/todo@1.0.0#Todo"

        /** What an app asks for to use every call of this class. */
        public fun access(purpose: String?): AccessRequest =
            AccessRequest(listOf(SHAPE), setOf(Action.READ, Action.CREATE, Action.MODIFY, Action.DELETE), purpose)
    }
}

private const val SCHEMA_ORG = "https://schema.org/"
private const val POTENTIAL = "PotentialActionStatus"
private const val COMPLETED = "CompletedActionStatus"
private val OWN_HOSTS = setOf("https://shapehub.org", "https://hypersona.org")

/** `https://shapehub.org/hypersona/todo@1.5.0/Todo.context.jsonld` and the server's own `/shapes/todo/1.5.0/…`. */
private val CONTEXT_ADDRESS =
    Regex("""(https?://[^/]+)/(?:(?:shapes|shapehub)/)?(?:hypersona/)?todo[@/]1(?:\.\d+){0,2}/Todo\.context\.jsonld""")

/** The context of todo 1.0.0, a copy of fixtures/todo-1.0.0/Todo.context.jsonld, so a to-do reads without a network. */
internal val CONTEXT: JsonObject = checkNotNull(
    jsonObject(
        """
        {"Todo":{"@id":"https://schema.org/Action","@context":{
          "xsd":"http://www.w3.org/2001/XMLSchema#",
          "name":"https://schema.org/name",
          "actionStatus":{"@id":"https://schema.org/actionStatus","@type":"@vocab","@context":{
            "PotentialActionStatus":"https://schema.org/PotentialActionStatus",
            "CompletedActionStatus":"https://schema.org/CompletedActionStatus"}},
          "dateCreated":{"@id":"https://schema.org/dateCreated","@type":"xsd:dateTime"},
          "endTime":{"@id":"https://schema.org/endTime","@type":"xsd:dateTime"}}}}
        """,
    ),
)

/** Whether every name of [CONTEXT] means the same here. A later 1.x adds names and changes none. */
private fun JsonObject.meansTodo(): Boolean = includes(this, CONTEXT)

private fun includes(given: JsonElement?, wanted: JsonElement): Boolean = when (wanted) {
    is JsonObject -> given is JsonObject && wanted.all { (name, value) -> includes(given[name], value) }
    else -> given == wanted
}
