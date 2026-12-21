package org.hypersona.client

import io.ktor.client.HttpClient
import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.request.header
import io.ktor.client.request.request
import io.ktor.client.request.setBody
import io.ktor.client.statement.readRawBytes
import io.ktor.http.ContentType
import io.ktor.http.Headers
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import io.ktor.http.content.TextContent
import kotlinx.io.IOException
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.coroutines.cancellation.CancellationException

internal class Answer(val status: Int, private val headers: Headers, val body: String) {
    val ok: Boolean get() = status in 200..299

    /** The body as a JSON object, or null when it is anything else. */
    val json: JsonObject? by lazy { jsonObject(body) }

    fun header(name: String): String? = headers[name]
}

/**
 * Every request of the library goes through here: no redirect is followed, since it could carry a token or a code to
 * another party, and nothing waits longer than [TIMEOUT_MS].
 */
internal class Http(private val engine: HttpClientEngine) {
    private val client = HttpClient(engine) {
        followRedirects = false
        expectSuccess = false
        install(HttpTimeout) {
            requestTimeoutMillis = TIMEOUT_MS
            connectTimeoutMillis = TIMEOUT_MS
            socketTimeoutMillis = TIMEOUT_MS
        }
    }

    suspend fun send(
        method: HttpMethod,
        address: Address,
        headers: Map<String, String> = emptyMap(),
        body: String? = null,
        contentType: String? = null,
    ): Answer = try {
        val response = client.request(address.text) {
            this.method = method
            header(HttpHeaders.CacheControl, "no-store")
            headers.forEach { (name, value) -> header(name, value) }
            if (body != null) {
                val type = contentType?.let(ContentType::parse) ?: ContentType.Application.OctetStream
                setBody(TextContent(body, type))
            }
        }
        // Always UTF-8, as JSON is, so an odd Content-Type changes nothing.
        Answer(response.status.value, response.headers, response.readRawBytes().decodeToString())
    } catch (_: IOException) {
        // The cause is left out: its message can hold the full address.
        throw HypersonaException(ErrorCodes.UNREACHABLE, "The server could not be reached")
    } catch (error: CancellationException) {
        throw error
    } catch (_: Exception) {
        throw invalidResponse("The server's answer could not be read")
    }

    suspend fun getJson(address: Address): Answer = send(HttpMethod.Get, address, mapOf(HttpHeaders.Accept to JSON))

    suspend fun postForm(address: Address, form: String): Answer =
        send(HttpMethod.Post, address, mapOf(HttpHeaders.Accept to JSON), form, FORM)

    /** Ktor closes only an engine it made itself. */
    fun close() {
        client.close()
        engine.close()
    }

    companion object {
        const val JSON = "application/json"
        private const val FORM = "application/x-www-form-urlencoded"
        private const val TIMEOUT_MS = 10_000L
    }
}

internal fun jsonObject(text: String): JsonObject? = try {
    Json.parseToJsonElement(text) as? JsonObject
} catch (_: SerializationException) {
    null
}

/** A member that is a string with something in it, or null. */
internal fun JsonObject.text(name: String): String? = this[name]?.text()

internal fun JsonElement.text(): String? =
    (this as? JsonPrimitive)?.takeIf { it.isString }?.content?.takeIf { it.isNotEmpty() }
