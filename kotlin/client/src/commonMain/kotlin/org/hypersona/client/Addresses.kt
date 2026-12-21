package org.hypersona.client

import io.ktor.http.URLBuilder
import io.ktor.http.Url
import io.ktor.http.encodeURLParameter

/** An absolute address that is safe to send a request to, and its origin. */
internal class Address private constructor(val text: String, private val url: Url) {
    /** Scheme, host and port: what a token may be sent to. */
    val origin: String = "${url.protocol.name}://${url.host.lowercase()}:${url.port}"
    val path: String = url.encodedPath

    /** Scheme, host and, when it is not the usual one, port. */
    val base: String = "${url.protocol.name}://${url.host}" + if (url.port == url.protocol.defaultPort) "" else ":${url.port}"
    val hasQueryOrFragment: Boolean = '?' in text || '#' in text

    companion object {
        /** Whitespace, control characters and the backslash are read differently by different URL parsers. */
        private val UNSAFE = Regex("""[\s\\\u0000-\u001f\u007f]""")
        private val ABSOLUTE = Regex("""https?://[^/?#@]+([/?#].*)?""")

        /** The address, or null unless it is https, or http to this device or a reserved `.test` name. */
        fun parse(text: String): Address? {
            if (UNSAFE.containsMatchIn(text) || !ABSOLUTE.matches(text)) return null
            val url = try {
                Url(text)
            } catch (_: Exception) {
                // Ktor has one exception for a bad address and another for a bad percent escape.
                return null
            }
            val local = url.host == "localhost" || url.host == "127.0.0.1" || url.host.endsWith(".test")
            return if (url.protocol.name == "https" || local) Address(text, url) else null
        }
    }
}

/** This address with [parameters] added to its query. */
internal fun Address.withParameters(vararg parameters: Pair<String, String>): String =
    URLBuilder(text).apply { parameters.forEach { (name, value) -> this.parameters.append(name, value) } }.buildString()

internal fun formBody(vararg fields: Pair<String, String?>): String = fields
    .mapNotNull { (name, value) -> value?.let { "$name=${it.encodeURLParameter()}" } }
    .joinToString("&")
