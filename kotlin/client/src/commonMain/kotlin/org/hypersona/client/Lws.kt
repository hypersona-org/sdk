package org.hypersona.client

import io.ktor.http.HttpHeaders
import io.ktor.http.HttpMethod
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** A stored document: its address, its version and its text. */
internal class Resource(val iri: String, val etag: String, val body: String)

/** The few Linked Web Storage requests a kind needs, each with the session's token. */
internal class Lws(private val session: Session, private val http: Http) {
    /**
     * Stores [body] in the home folder of [shape], which the server makes the first time. An answer that got lost is
     * asked for once more under the same key, so the document is stored once.
     */
    suspend fun create(shape: String, body: String): Resource {
        val authorized = session.authorize()
        val home = home(authorized, shape)
        val headers = mapOf(
            "Link" to conformsTo(shape),
            "Idempotency-Key" to "\"${base64Url(secureRandom(16))}\"",
        )
        val answer = try {
            request(authorized, HttpMethod.Post, home, headers, body)
        } catch (error: HypersonaException) {
            if (error.code != ErrorCodes.UNREACHABLE) throw error
            request(authorized, HttpMethod.Post, home, headers, body)
        }
        val iri = answer.header(HttpHeaders.Location) ?: throw invalidResponse("The server does not say where it stored the document")
        within(authorized, iri)
        return Resource(iri, answer.etag(), body)
    }

    suspend fun read(iri: String): Resource {
        val answer = request(session.authorize(), HttpMethod.Get, iri, mapOf(HttpHeaders.Accept to JSON_LD))
        return Resource(iri, answer.etag(), answer.body)
    }

    /** Replaces the content, unless the document changed since [etag]. */
    suspend fun replace(iri: String, etag: String, body: String): Resource {
        val answer = request(session.authorize(), HttpMethod.Put, iri, mapOf(HttpHeaders.IfMatch to etag), body)
        return Resource(iri, answer.etag(), body)
    }

    /** Deletes the document, unless it changed since [etag]. */
    suspend fun delete(iri: String, etag: String) {
        request(session.authorize(), HttpMethod.Delete, iri, mapOf(HttpHeaders.IfMatch to etag))
    }

    /** The folder where the server and every app keep documents of [shape]. */
    private suspend fun home(authorized: Authorized, shape: String): String {
        val answer = request(
            authorized,
            HttpMethod.Post,
            "${root(authorized)}types/homes",
            mapOf(HttpHeaders.Accept to Http.JSON),
            buildJsonObject { put("shape", JsonPrimitive(shape)) }.toString(),
            Http.JSON,
        )
        return answer.json?.text("container") ?: throw invalidResponse("The server names no folder for this kind")
    }

    private suspend fun request(
        authorized: Authorized,
        method: HttpMethod,
        iri: String,
        headers: Map<String, String>,
        body: String? = null,
        contentType: String = JSON_LD,
    ): Answer {
        val address = within(authorized, iri)
        val answer = http.send(method, address, headers + (HttpHeaders.Authorization to "Bearer ${authorized.token}"), body, contentType)
        if (!answer.ok) throw problem(answer)
        return answer
    }

    /** The address, checked to be in the persona's own storage: a token goes nowhere else. */
    private fun within(authorized: Authorized, iri: String): Address {
        val root = root(authorized)
        return Address.parse(iri)?.takeIf { iri.startsWith(root) && !it.climbs() }
            ?: throw HypersonaException(ErrorCodes.INVALID_REQUEST, "The address is not in the connected storage")
    }

    /** `{base}/p/{personaId}/`, from the storage's address `{base}/p/{personaId}/storage`. */
    private fun root(authorized: Authorized): String = authorized.storage.removeSuffix("storage")

    private fun Answer.etag(): String =
        header(HttpHeaders.ETag) ?: throw invalidResponse("The server names no version for the document")

    private companion object {
        const val JSON_LD = "application/ld+json"

        fun conformsTo(shape: String) = "<$shape>; rel=\"http://purl.org/dc/terms/conformsTo\""
    }
}

private val ENCODED_DOT = Regex("%2e", RegexOption.IGNORE_CASE)
private val ENCODED_SLASH = Regex("%2f", RegexOption.IGNORE_CASE)

/** Whether the path has a `.` or `..` in it, plain or encoded: an HTTP stack resolves both to another folder. */
private fun Address.climbs(): Boolean =
    path.replace(ENCODED_DOT, ".").replace(ENCODED_SLASH, "/").split('/').any { it == "." || it == ".." }

private val CHALLENGE_ERROR = Regex("""(?:^|[\s,])error="([A-Za-z0-9_.-]{1,64})"""")
private val CHALLENGE_DETAIL = Regex("""(?:^|[\s,])error_description="([^"\\]*)"""")

/** The server's refusal: a problem document (RFC 9457), or a Bearer challenge (RFC 6750). */
private fun problem(answer: Answer): HypersonaException {
    val body = answer.json
    val challenge = answer.header(HttpHeaders.WWWAuthenticate).orEmpty()
    val named = body?.text("code") ?: CHALLENGE_ERROR.find(challenge)?.groupValues?.get(1)
    val code = when {
        answer.status == PRECONDITION_FAILED -> ErrorCodes.CHANGED
        else -> safeCode(named)
    }
    val message = body?.text("detail")
        ?: CHALLENGE_DETAIL.find(challenge)?.groupValues?.get(1)?.takeIf { it.isNotEmpty() }
        ?: body?.text("title")
        ?: "The server answered HTTP ${answer.status}"
    return HypersonaException(code, message, answer.status, answer.header(HttpHeaders.RetryAfter)?.trim()?.toIntOrNull())
}

private const val PRECONDITION_FAILED = 412
