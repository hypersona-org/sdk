package org.hypersona.client

import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockRequestHandleScope
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.client.request.HttpResponseData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.Parameters
import io.ktor.http.Url
import io.ktor.http.content.OutgoingContent
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import io.ktor.http.parseQueryString
import kotlinx.io.IOException
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.add
import kotlin.time.Clock
import kotlin.time.Duration.Companion.seconds
import kotlin.time.Duration
import kotlin.time.Instant

const val BASE = "https://hypersona.test"
const val ROOT = "$BASE/p/persona-1/"
const val CLIENT_ID = "org.example.todos"
const val REDIRECT_URI = "org.hypersona.app.example.todos:/callback"
const val JSON_LD = "application/ld+json"

/** A clock the test moves. */
class FakeClock : Clock {
    private var time = Instant.parse("2026-12-21T09:00:00Z")

    override fun now(): Instant = time

    fun pass(duration: Duration) {
        time += duration
    }
}

class Seen(val method: String, val url: String, val request: HttpRequestData, val body: String) {
    val form: Parameters get() = parseQueryString(body)

    fun header(name: String): String? = request.headers[name]
}

class Stored(var body: String, var version: Int, val shape: String?)

/**
 * FIXTURE: an in-memory stand-in for a Hypersona server. It signs nobody in, shows no approval page and issues no real
 * token. A test that passes against it shows what this library sends and how it reads an answer, and nothing about the
 * real server.
 */
class FakeHypersona {
    val seen = mutableListOf<Seen>()
    val documents = mutableMapOf<String, Stored>()

    /** Answers in place of the server when it returns something. */
    var instead: (suspend MockRequestHandleScope.(Seen) -> HttpResponseData?)? = null

    /** The request the server handles while its answer gets lost on the way back, once. */
    var losesAnswerTo: ((Seen) -> Boolean)? = null

    /** Changes the metadata, the ID token's claims or the token response. */
    /** Before the type and the claims moved to hypersona.org, a server gave them under their earlier names alone. */
    var earlierNamesOnly = false
    var metadata: JsonObjectBuilder.() -> Unit = {}
    var claims: JsonObjectBuilder.() -> Unit = {}
    var tokenResponse: JsonObjectBuilder.() -> Unit = {}

    private var issued = 0
    private val pushed = mutableMapOf<String, Parameters>()
    private val codes = mutableMapOf<String, Parameters>()
    private val folders = mutableMapOf<String, String>()
    private val keys = mutableMapOf<String, String>()
    private var liveRefresh: String? = null
    private var liveAccess: String? = null

    val engine = MockEngine { request ->
        val seen = Seen(request.method.value, request.url.toString(), request, text(request.body))
        this@FakeHypersona.seen += seen
        val answer = instead?.invoke(this, seen) ?: answer(seen)
        if (losesAnswerTo?.invoke(seen) == true) {
            losesAnswerTo = null
            throw IOException("the answer got lost")
        }
        answer
    }

    fun sent(path: String): List<Seen> = seen.filter { it.url.substringBefore('?') == "$BASE$path" }

    /** Stands in for the browser and the person's yes: gives the address the browser returns to. */
    fun approve(address: String): String {
        val request = pushed.getValue(checkNotNull(Url(address).parameters["request_uri"]))
        val code = "code-${++issued}"
        codes[code] = request
        return "${request["redirect_uri"]}?code=$code&state=${request["state"]}&iss=https%3A%2F%2Fhypersona.test"
    }

    private fun MockRequestHandleScope.answer(seen: Seen): HttpResponseData = when (seen.url.removePrefix(BASE)) {
        "/.well-known/oauth-authorization-server" -> json {
            put("issuer", BASE)
            put("authorization_endpoint", "$BASE/oauth/authorize")
            put("token_endpoint", "$BASE/oauth/token")
            put("pushed_authorization_request_endpoint", "$BASE/oauth/par")
            put("revocation_endpoint", "$BASE/oauth/revoke")
            put("authorization_response_iss_parameter_supported", true)
            putJsonArray("code_challenge_methods_supported") { add("S256") }
            putJsonArray("authorization_details_types_supported") {
                if (!earlierNamesOnly) add(PERSONA_DATA)
                add(EARLIER_PERSONA_DATA)
            }
            metadata()
        }
        "/oauth/par" -> {
            val uri = "urn:ietf:params:oauth:request_uri:${++issued}"
            pushed[uri] = seen.form
            json(HttpStatusCode.Created) {
                put("request_uri", uri)
                put("expires_in", 60)
            }
        }
        "/oauth/token" -> token(seen.form)
        "/oauth/revoke" -> {
            liveRefresh = null
            respond("")
        }
        else -> if (seen.header("Authorization") == "Bearer $liveAccess") storage(seen) else problem(401, "invalid_token")
    }

    private fun MockRequestHandleScope.token(form: Parameters): HttpResponseData {
        val request = if (form["grant_type"] == "refresh_token") {
            if (form["refresh_token"] != liveRefresh) {
                liveRefresh = null
                return json(HttpStatusCode.BadRequest) { put("error", "invalid_grant") }
            }
            null
        } else {
            val request = codes.remove(form["code"])
            val challenge = base64Url(sha256(form["code_verifier"].orEmpty().encodeToByteArray()))
            if (request == null || request["code_challenge"] != challenge || request["redirect_uri"] != form["redirect_uri"]) {
                return json(HttpStatusCode.BadRequest) { put("error", "invalid_grant") }
            }
            request
        }
        val number = ++issued
        liveAccess = "access-$number"
        liveRefresh = "refresh-$number"
        return json {
            put("access_token", "access-$number")
            put("refresh_token", "refresh-$number")
            put("token_type", "Bearer")
            put("expires_in", 300)
            putJsonArray("authorization_details") {
                addJsonObject {
                    put("type", if (earlierNamesOnly) EARLIER_PERSONA_DATA else PERSONA_DATA)
                    putJsonArray("locations") { add(ROOT) }
                }
            }
            if (request != null) put("id_token", idToken(request["nonce"].orEmpty()))
            tokenResponse()
        }
    }

    private fun idToken(nonce: String): String {
        val claims = buildJsonObject {
            put("iss", BASE)
            put("aud", CLIENT_ID)
            put("sub", "$BASE/cid/persona-1")
            put("nonce", nonce)
            put("https://hypersona.${if (earlierNamesOnly) "app" else "org"}/ns/claims#persona_name", "Work")
            claims()
        }
        return "e30.${base64Url(claims.toString().encodeToByteArray())}.signature"
    }

    private fun MockRequestHandleScope.storage(seen: Seen): HttpResponseData {
        if (seen.url == "${ROOT}types/homes") {
            val shape = checkNotNull(jsonObject(seen.body)?.text("shape"))
            val folder = folders.getOrPut(shape) { "${ROOT}r/folder-${folders.size + 1}" }
            return json { put("container", folder) }
        }
        if (seen.url in folders.values && seen.method == HttpMethod.Post.value) return create(seen)
        val stored = documents[seen.url] ?: return problem(404, "not_found")
        val given = seen.header(HttpHeaders.IfMatch)
        if (given != null && given != "\"${stored.version}\"") return problem(412, "precondition_failed")
        return when (seen.method) {
            "GET" -> respond(stored.body, HttpStatusCode.OK, headersOf(HttpHeaders.ETag, "\"${stored.version}\""))
            "PUT" -> {
                stored.body = seen.body
                stored.version++
                respond("", HttpStatusCode.NoContent, headersOf(HttpHeaders.ETag, "\"${stored.version}\""))
            }
            "DELETE" -> {
                documents.remove(seen.url)
                respond("", HttpStatusCode.NoContent)
            }
            else -> problem(405, "method_not_allowed")
        }
    }

    private fun MockRequestHandleScope.create(seen: Seen): HttpResponseData {
        val iri = keys.getOrPut(checkNotNull(seen.header("Idempotency-Key"))) {
            val iri = "${ROOT}r/${documents.size + 1}"
            documents[iri] = Stored(seen.body, 1, seen.header("Link")?.substringAfter('<')?.substringBefore('>'))
            iri
        }
        return respond(
            "",
            HttpStatusCode.Created,
            headersOf(HttpHeaders.Location to listOf(iri), HttpHeaders.ETag to listOf("\"${documents.getValue(iri).version}\"")),
        )
    }

    fun MockRequestHandleScope.problem(status: Int, code: String): HttpResponseData = json(HttpStatusCode.fromValue(status)) {
        put("code", code)
        put("detail", "Detail of $code")
    }

    fun MockRequestHandleScope.json(status: HttpStatusCode = HttpStatusCode.OK, build: JsonObjectBuilder.() -> Unit): HttpResponseData =
        respond(buildJsonObject(build).toString(), status, headersOf(HttpHeaders.ContentType, "application/json"))

    private fun text(body: OutgoingContent): String = (body as? TextContent)?.text.orEmpty()
}

/** Makes every request to [path] fail as a lost network does; the server never sees it. */
fun FakeHypersona.offlineAt(path: String) {
    instead = { seen -> if (seen.url == "$BASE$path") throw IOException("no network") else null }
}

fun config(access: List<AccessRequest> = listOf(Todos.access("Shows your to-dos"))) =
    HypersonaConfig(BASE, CLIENT_ID, REDIRECT_URI, access)

/** A client of [server], with the pieces a test looks at. */
class Phone(val server: FakeHypersona = FakeHypersona(), val store: SessionStore = InMemorySessionStore(), config: HypersonaConfig = config()) {
    val clock = FakeClock()
    val client = HypersonaClient(config, store, server.engine, clock)
    val session: Session = client.session
    val todos: Todos = client.todos

    suspend fun signIn(): Connection = session.complete(server.approve(session.start()))

    /** Lets the access token of five minutes lapse. */
    fun fiveMinutesLater() = clock.pass(301.seconds)
}

fun document(vararg fields: Pair<String, String>): JsonObject = JsonObject(
    mapOf("@context" to CONTEXT, "@id" to JsonPrimitive(""), "@type" to JsonPrimitive("Todo")) +
        fields.associate { (name, value) -> name to JsonPrimitive(value) },
)
