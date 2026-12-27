package org.hypersona.client

import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.headersOf
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class TodosTest {
    private val phone = Phone()
    private val server = phone.server
    private val todos = phone.todos

    private suspend fun failure(block: suspend () -> Unit): HypersonaException = assertFailsWith<HypersonaException> { block() }

    @Test
    fun createsReadsChangesAndDeletesATodo() = runTest {
        phone.signIn()

        val made = todos.create("Water the plants")
        assertFalse(made.isDone)
        assertEquals("2026-12-21T09:00:00Z", made.dateCreated)
        assertEquals(Todos.SHAPE, server.documents.getValue(made.iri).shape)

        val read = todos.read(made.iri)
        assertEquals("Water the plants", read.name)

        val done = todos.update(read, "Water all the plants", done = true)
        assertTrue(done.isDone)
        assertNotNull(done.endTime)
        val again = todos.read(made.iri)
        assertEquals("Water all the plants", again.name)
        assertTrue(again.isDone)

        todos.delete(done)
        assertEquals(404, failure { todos.read(made.iri) }.status)
    }

    @Test
    fun writesADocumentThatNamesItselfInTheHomeFolder() = runTest {
        phone.signIn()
        todos.create("Buy bread")

        val sent = server.sent("/p/persona-1/r/folder-1").single()
        assertEquals("<${Todos.SHAPE}>; rel=\"http://purl.org/dc/terms/conformsTo\"", sent.header("Link"))
        assertEquals(JSON_LD, sent.request.body.contentType.toString())
        val body = assertNotNull(jsonObject(sent.body))
        assertEquals(JsonPrimitive(""), body["@id"])
        assertEquals("PotentialActionStatus", body.text("actionStatus"))
    }

    @Test
    fun aLostAnswerDoesNotMakeASecondTodo() = runTest {
        phone.signIn()
        server.losesAnswerTo = { it.method == "POST" && "folder" in it.url }
        todos.create("Call the garage")

        val (first, second) = server.sent("/p/persona-1/r/folder-1").map { it.header("Idempotency-Key") }
        assertEquals(first, second)
        assertEquals(1, server.documents.size)
    }

    @Test
    fun refusesToOverwriteWhatChangedInBetween() = runTest {
        phone.signIn()
        val mine = todos.create("Plan the trip")
        todos.update(todos.read(mine.iri), "Plan the trip to Ghent", done = false)

        assertEquals(ErrorCodes.CHANGED, failure { todos.update(mine, "Plan nothing", done = false) }.code)
        assertEquals(ErrorCodes.CHANGED, failure { todos.delete(mine) }.code)
        assertEquals("Plan the trip to Ghent", todos.read(mine.iri).name)
    }

    @Test
    fun keepsWhatAnotherAppWrote() = runTest {
        phone.signIn()
        val iri = todos.create("Read a book").iri
        val rich = document(
            "name" to "Read a book",
            "actionStatus" to "https://schema.org/PotentialActionStatus",
            "dateCreated" to "2026-12-01T08:00:00Z",
            "due" to "2026-12-31T08:00:00Z",
            "statusGroup" to "ActiveActionStatus",
        )
        server.documents.getValue(iri).body = rich.toString()

        val renamed = todos.update(todos.read(iri), "Read two books", done = false)
        assertEquals("2026-12-31T08:00:00Z", renamed.document.text("due"))
        assertEquals("ActiveActionStatus", renamed.document.text("statusGroup"))

        val done = todos.update(renamed, renamed.name, done = true)
        assertNull(done.document["statusGroup"])
        val open = todos.update(done, done.name, done = false)
        assertNull(open.endTime)
        assertEquals("2026-12-31T08:00:00Z", open.document.text("due"))
    }

    @Test
    fun readsATodoWhoseContextIsAnAddress() = runTest {
        phone.signIn()
        val iri = todos.create("Sweep").iri
        val fields = document("name" to "Sweep", "actionStatus" to "CompletedActionStatus")
        fun store(context: String) {
            server.documents.getValue(iri).body = JsonObject(fields + ("@context" to JsonPrimitive(context))).toString()
        }

        val known = listOf(
            "https://shapehub.org/hypersona/todo@1.5.0/Todo.context.jsonld",
            "$BASE/shapes/todo/1.0.0/Todo.context.jsonld",
        )
        for (context in known) {
            store(context)
            assertTrue(todos.read(iri).isDone, context)
        }
        val unknown = listOf(
            "https://evil.test/hypersona/todo@1.5.0/Todo.context.jsonld",
            "https://shapehub.org/hypersona/todo@2.0.0/Todo.context.jsonld",
            "https://shapehub.org/acme/todo@1.0.0/Todo.context.jsonld",
        )
        for (context in unknown) {
            store(context)
            assertEquals(ErrorCodes.UNREADABLE, failure { todos.read(iri) }.code, context)
        }
    }

    @Test
    fun saysThatADocumentIsNoTodoItCanRead() = runTest {
        phone.signIn()
        val iri = todos.create("Mop").iri
        val other = JsonObject(mapOf("Todo" to JsonPrimitive("https://example.org/Song")))
        val bodies = listOf(
            "not json",
            "[]",
            document("actionStatus" to "PotentialActionStatus").toString(),
            JsonObject(document("name" to "Mop") + ("@type" to JsonPrimitive("Note"))).toString(),
            JsonObject(document("name" to "Mop") + ("@context" to other)).toString(),
        )
        for (body in bodies) {
            server.documents.getValue(iri).body = body
            assertEquals(ErrorCodes.UNREADABLE, failure { todos.read(iri) }.code, body)
        }
    }

    @Test
    fun sendsTheTokenToThePersonasStorageOnly() = runTest {
        phone.signIn()
        val before = server.seen.size
        val elsewhere = listOf("https://evil.test/p/persona-1/r/1", "$BASE/p/persona-2/r/1", "${ROOT}../persona-2/r/1", "$BASE/p/persona-1", "r/1") +
            listOf("%2e%2e/other/r/1", "%2E%2E/%2e%2e/api/admin/personas", ".%2e/other/r/1", "r/%2e/1", "r/..%2f..%2fother", "r/1?%").map { ROOT + it } +
            "https://evil.test/?%"
        for (iri in elsewhere) {
            assertEquals(ErrorCodes.INVALID_REQUEST, failure { todos.read(iri) }.code, iri)
        }
        assertEquals(before, server.seen.size)
    }

    @Test
    fun readsAnAnswerWhateverItsContentTypeSays() = runTest {
        phone.signIn()
        val iri = todos.create("Dust").iri
        for (type in listOf("nonsense", "application/ld+json; charset=nonsense", "")) {
            server.instead = {
                respond(document("name" to "Caf\u00e9").toString(), HttpStatusCode.OK, headersOf(HttpHeaders.ContentType to listOf(type), HttpHeaders.ETag to listOf("\"1\"")))
            }
            assertEquals("Caf\u00e9", todos.read(iri).name, type)
        }
    }

    @Test
    fun saysThatAnAnswerCannotBeRead() = runTest {
        phone.signIn()
        server.instead = { throw IllegalStateException("broken") }

        assertEquals(ErrorCodes.INVALID_RESPONSE, failure { todos.read("${ROOT}r/1") }.code)
    }

    @Test
    fun refusesAFolderOutsideTheStorage() = runTest {
        phone.signIn()
        server.instead = { seen ->
            if (seen.url.endsWith("/types/homes")) with(server) { json { this.put("container", JsonPrimitive("https://evil.test/r/1")) } } else null
        }
        assertEquals(ErrorCodes.INVALID_REQUEST, failure { todos.create("Dust") }.code)
        assertTrue(server.seen.none { "evil.test" in it.url })
    }

    @Test
    fun passesOnWhatTheServerSays() = runTest {
        phone.signIn()
        server.instead = { respond("""{"code":"quota_exceeded","detail":"Your storage is full."}""", HttpStatusCode.InsufficientStorage) }
        val full = failure { todos.create("Iron") }
        assertEquals("quota_exceeded", full.code)
        assertEquals("Your storage is full.", full.message)

        server.instead = {
            respond(
                "",
                HttpStatusCode.Forbidden,
                headersOf(
                    HttpHeaders.WWWAuthenticate to
                        listOf("Bearer realm=\"x\", error=\"consent_required\", error_description=\"Allow this app first.\""),
                    HttpHeaders.RetryAfter to listOf("30"),
                ),
            )
        }
        val refused = failure { todos.read("${ROOT}r/1") }
        assertEquals("consent_required", refused.code)
        assertEquals("Allow this app first.", refused.message)
        assertEquals(30, refused.retryAfterSeconds)
    }

    @Test
    fun needsANameAndAConnection() = runTest {
        assertEquals(ErrorCodes.LOGIN_REQUIRED, failure { todos.create("Fold") }.code)
        phone.signIn()
        assertEquals(ErrorCodes.INVALID_REQUEST, failure { todos.create("  ") }.code)
    }
}
