package org.hypersona.client

import io.ktor.http.parseQueryString
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlin.concurrent.Volatile
import kotlin.coroutines.cancellation.CancellationException
import kotlin.time.Clock

/**
 * The app, as Hypersona knows it.
 *
 * @property issuer the Hypersona server, `https://app.hypersona.org`.
 * @property clientId the app's client id.
 * @property redirectUri where the browser returns to: an address in the app's own scheme, or an https link it claims.
 * @property access what the app asks the person for.
 */
public class HypersonaConfig(
    public val issuer: String,
    public val clientId: String,
    public val redirectUri: String,
    public val access: List<AccessRequest>,
)

/**
 * The persona the person connected.
 *
 * @property subject the identifier the app signed in with.
 * @property storage the address of the persona's storage. Compare this to tell two connections apart.
 * @property name the persona's name, when it has one: text to show, not an identifier.
 */
public class Connection internal constructor(
    public val subject: String,
    public val storage: String,
    public val name: String?,
)

/**
 * One connection to Hypersona: sign in, hold the tokens, refresh them, sign out.
 *
 * Signing in takes two calls. [start] gives an address to open in the system's sign-in browser, and [complete] takes
 * the address the browser returned to. The app never sees the person's sign-in, and never sees a token.
 */
public class Session internal constructor(
    private val config: HypersonaConfig,
    private val store: SessionStore,
    private val http: Http,
    private val clock: Clock,
) {
    /** One change at a time: a refresh token works once, and sending a used one again ends the connection. */
    private val turn = Mutex()

    @Volatile
    private var kept: Kept = restore()

    /** The persona in use, or null when nobody is signed in. */
    public val connection: Connection?
        get() = kept.signedIn?.let { Connection(it.subject, it.storage, it.name) }

    /**
     * Starts a sign-in and gives the address to open. The request itself, with what the app asks for, goes straight to
     * the server (RFC 9126), so the address holds nothing but the client id and a reference.
     *
     * After an earlier connection the person comes back to the same persona. With [choosePersona] they are asked which
     * one, for a "switch persona" button.
     */
    @Throws(HypersonaException::class, CancellationException::class)
    public suspend fun start(choosePersona: Boolean): String = turn.withLock {
        val configured = issuerAddress()
        checkAccess()
        val issuer = http.discover(configured)
        val pending = Pending(
            verifier = base64Url(secureRandom(32)),
            state = base64Url(secureRandom(16)),
            nonce = base64Url(secureRandom(16)),
        )
        val requestUri = push(issuer, pending, choosePersona)
        keep(kept.copy(issuer = issuer, pending = pending))
        address(issuer.authorizationEndpoint).withParameters("client_id" to config.clientId, "request_uri" to requestUri)
    }

    /** Starts a sign-in to the persona used last, or to one the person chooses the first time. */
    @Throws(HypersonaException::class, CancellationException::class)
    public suspend fun start(): String = start(choosePersona = false)

    /**
     * Finishes the sign-in with [callback], the full address the browser returned to. It throws with the server's code,
     * such as `access_denied`, when the person said no. A callback works once.
     */
    @Throws(HypersonaException::class, CancellationException::class)
    public suspend fun complete(callback: String): Connection = turn.withLock {
        val pending = kept.pending
        val issuer = kept.issuer
        if (pending == null || issuer == null) {
            throw HypersonaException(ErrorCodes.STATE_MISMATCH, "No sign-in is in progress")
        }
        val parameters = Callback(callback)
        if (!constantTimeEquals(parameters["state"].orEmpty(), pending.state)) {
            throw HypersonaException(ErrorCodes.STATE_MISMATCH, "The callback does not belong to this sign-in")
        }
        // The state is proven, so it is spent, whatever follows.
        keep(kept.copy(pending = null))
        val code = parameters.code(issuer)
        // The code works once: leaving the screen now must not lose the tokens it buys.
        withContext(NonCancellable) {
            val signedIn = exchange(issuer, pending, code)
            keep(kept.copy(signedIn = signedIn, persona = signedIn.storage))
            Connection(signedIn.subject, signedIn.storage, signedIn.name)
        }
    }

    /**
     * Signs out: forgets the tokens and the persona here first, then asks the server to revoke them (RFC 7009). Without
     * a network the server's copy lapses on its own. A screen that closes does not stop it.
     */
    @Throws(CancellationException::class)
    public suspend fun disconnect(): Unit = withContext(NonCancellable) {
        // The wait for a refresh that is under way is inside too, or closing the screen would keep the person signed in.
        turn.withLock {
            val before = kept
            keep(Kept())
            revoke(before)
        }
    }

    private suspend fun revoke(before: Kept) {
        val endpoint = before.issuer?.revocationEndpoint?.let(Address::parse) ?: return
        val tokens = before.signedIn?.tokens ?: return
        // A refresh token takes its whole family with it, the access token included.
        val (token, hint) = tokens.refresh?.let { it to "refresh_token" } ?: (tokens.access to "access_token")
        val form = formBody("token" to token, "token_type_hint" to hint, "client_id" to config.clientId)
        try {
            http.postForm(endpoint, form)
        } catch (_: HypersonaException) {
            // Offline: the app is signed out here either way.
        }
    }

    /** The storage in use and a token for it, refreshed first when it lapses within a minute. */
    internal suspend fun authorize(): Authorized = turn.withLock {
        val signedIn = kept.signedIn ?: throw loginRequired()
        val now = clock.now().toEpochMilliseconds()
        if (!signedIn.tokens.expiresWithin(REFRESH_AHEAD_MS, now)) return@withLock signedIn.authorized()
        val refresh = signedIn.tokens.refresh
        val issuer = kept.issuer
        if (refresh == null || issuer == null) {
            if (!signedIn.tokens.expiresWithin(0, now)) return@withLock signedIn.authorized()
            keep(kept.copy(signedIn = null))
            throw loginRequired()
        }
        try {
            // The refresh token is spent once it is sent: a caller that gives up must not lose the next one.
            withContext(NonCancellable) {
                val payload = tokenAnswer(
                    http.postForm(
                        address(issuer.tokenEndpoint),
                        formBody("grant_type" to "refresh_token", "refresh_token" to refresh, "client_id" to config.clientId),
                    ),
                )
                val next = signedIn.copy(tokens = tokensOf(payload, clock.now().toEpochMilliseconds()))
                keep(kept.copy(signedIn = next))
                next.authorized()
            }
        } catch (error: HypersonaException) {
            if (error.refused()) {
                keep(kept.copy(signedIn = null))
                throw loginRequired()
            }
            // No network or a server error says nothing about the connection: the token that is left may still do.
            if (signedIn.tokens.expiresWithin(0, now)) throw error
            signedIn.authorized()
        }
    }

    private suspend fun push(issuer: Issuer, pending: Pending, choosePersona: Boolean): String {
        val form = formBody(
            "response_type" to "code",
            "client_id" to config.clientId,
            "redirect_uri" to config.redirectUri,
            "code_challenge" to base64Url(sha256(pending.verifier.encodeToByteArray())),
            "code_challenge_method" to "S256",
            "state" to pending.state,
            "scope" to "openid",
            "nonce" to pending.nonce,
            "login_hint" to kept.persona,
            "prompt" to if (choosePersona) "select_account" else null,
            "authorization_details" to authorizationDetails(config.access, issuer.personaData).toString(),
        )
        val answer = http.postForm(address(issuer.pushEndpoint), form)
        if (!answer.ok) {
            val code = safeCode(answer.json?.text("error"))
            throw HypersonaException(code, "The server refused the sign-in request ($code, HTTP ${answer.status})", answer.status)
        }
        return answer.json?.text("request_uri")?.takeIf { it.length <= MAX_REQUEST_URI }
            ?: throw invalidResponse("The server's answer names no sign-in request")
    }

    private suspend fun exchange(issuer: Issuer, pending: Pending, code: String): SignedIn {
        val payload = tokenAnswer(
            http.postForm(
                address(issuer.tokenEndpoint),
                formBody(
                    "grant_type" to "authorization_code",
                    "code" to code,
                    "redirect_uri" to config.redirectUri,
                    "client_id" to config.clientId,
                    "code_verifier" to pending.verifier,
                ),
            ),
        )
        val persona = personaOf(payload, issuer.issuer, config.clientId, pending.nonce)
        val storage = storageOf(payload, issuerAddress()) ?: findStorage(persona.subject)
        return SignedIn(persona.subject, storage, persona.name, tokensOf(payload, clock.now().toEpochMilliseconds()))
    }

    /** The storage the persona's identifier document names, for a server whose token response names none. */
    private suspend fun findStorage(subject: String): String {
        val issuer = issuerAddress()
        val identifier = Address.parse(subject)?.takeIf { it.origin == issuer.origin }
            ?: throw discoveryFailed("The persona's identifier is not on this server")
        val document = http.getJson(identifier).takeIf { it.ok }?.json
        if (document?.text("id") != subject) {
            throw discoveryFailed("The persona's identifier document is not available")
        }
        return (document["service"] as? JsonArray).orEmpty()
            .filterIsInstance<JsonObject>()
            .filter { service ->
                val type = service["type"]
                type?.text() == STORAGE_SERVICE || (type as? JsonArray)?.contains(JsonPrimitive(STORAGE_SERVICE)) == true
            }
            .firstNotNullOfOrNull { it.text("serviceEndpoint") }
            ?.takeIf { Address.parse(it)?.origin == issuer.origin }
            ?: throw discoveryFailed("The persona's identifier document names no storage on this server")
    }

    private fun checkAccess() {
        if (config.access.isEmpty() || config.access.any { it.shapes.isEmpty() || it.actions.isEmpty() }) {
            throw HypersonaException(ErrorCodes.INVALID_REQUEST, "The access request names no kind of data or no action")
        }
        if (config.access.mapNotNull { it.purpose }.distinct().size > 1) {
            throw HypersonaException(ErrorCodes.INVALID_REQUEST, "The access request gives more than one purpose")
        }
    }

    private fun issuerAddress(): Address = Address.parse(config.issuer)?.takeUnless { it.hasQueryOrFragment }
        ?: throw HypersonaException(ErrorCodes.INVALID_REQUEST, "The server's address must be an https address")

    /** An address of the issuer record, which was checked when it was made or restored. */
    private fun address(text: String): Address = Address.parse(text) ?: throw discoveryFailed("The sign-in metadata is not usable")

    private fun keep(next: Kept) {
        kept = next
        try {
            if (next.isEmpty) store.clear() else store.write(Json.encodeToString(Record(config.issuer, config.clientId, next)))
        } catch (_: Exception) {
            // A store that refuses leaves the session in memory.
        }
    }

    /** What the store holds, unless it was kept for another server or another app. */
    private fun restore(): Kept {
        val record = try {
            store.read()?.let { LENIENT.decodeFromString<Record>(it) }
        } catch (_: Exception) {
            null
        }
        if (record == null || record.server != config.issuer || record.clientId != config.clientId) return Kept()
        val configured = Address.parse(config.issuer) ?: return Kept()
        val storage = record.kept.signedIn?.storage
        val fits = record.kept.issuer?.belongsTo(configured) != false &&
            (storage == null || Address.parse(storage)?.origin == configured.origin)
        return if (fits) record.kept else Kept()
    }

    private companion object {
        const val REFRESH_AHEAD_MS = 60_000L
        const val MAX_REQUEST_URI = 512
        const val STORAGE_SERVICE = "https://www.w3.org/ns/lws#Storage"
        val LENIENT = Json { ignoreUnknownKeys = true }
    }
}

/** A token and the storage it is for, so that a switch of persona in between never mixes the two. */
internal class Authorized(val storage: String, val token: String)

@Serializable
internal class Pending(val verifier: String, val state: String, val nonce: String)

@Serializable
internal class SignedIn(val subject: String, val storage: String, val name: String?, val tokens: Tokens) {
    fun copy(tokens: Tokens): SignedIn = SignedIn(subject, storage, name, tokens)

    fun authorized(): Authorized = Authorized(storage, tokens.access)
}

/**
 * What a session holds. [persona] is the storage of the last connection, which the next sign-in names. The subject would
 * not do: it can be the person's, the same for all their personas.
 */
@Serializable
internal data class Kept(
    val issuer: Issuer? = null,
    val pending: Pending? = null,
    val signedIn: SignedIn? = null,
    val persona: String? = null,
) {
    val isEmpty: Boolean get() = pending == null && signedIn == null && persona == null
}

@Serializable
private class Record(val server: String, val clientId: String, val kept: Kept)

/** The parameters of the address the browser returned to. */
private class Callback(address: String) {
    private val parameters = try {
        parseQueryString(address.substringBefore('#').substringAfter('?', ""))
    } catch (_: Exception) {
        // Any app or web page can open the app's scheme, so a callback can hold anything, a bad percent escape too.
        throw HypersonaException(ErrorCodes.STATE_MISMATCH, "The callback cannot be read")
    }

    /** A parameter that is there once; one sent twice is as good as missing. */
    operator fun get(name: String): String? = parameters.getAll(name)?.singleOrNull()

    fun code(issuer: Issuer): String {
        // RFC 9207: a server that says it names itself always does, and what is named must be this server.
        val expected = issuer.namesItself || "iss" in parameters
        if (expected && this["iss"]?.trimEnd('/') != issuer.issuer.trimEnd('/')) {
            throw HypersonaException(ErrorCodes.STATE_MISMATCH, "The callback does not come from this server")
        }
        if ("error" in parameters) {
            val code = safeCode(this["error"])
            throw HypersonaException(code, "The sign-in ended with $code")
        }
        return this["code"]?.takeIf { it.isNotEmpty() }
            ?: throw HypersonaException(ErrorCodes.INVALID_RESPONSE, "The callback carries no code")
    }
}

/** The token endpoint said no. A server error or a rate limit is not an answer about the connection. */
private fun HypersonaException.refused(): Boolean = status != null && status in 400..499 && status != 429

private fun loginRequired() = HypersonaException(ErrorCodes.LOGIN_REQUIRED, "Nobody is signed in")

private fun constantTimeEquals(left: String, right: String): Boolean {
    val a = left.encodeToByteArray()
    val b = right.encodeToByteArray()
    var difference = a.size xor b.size
    for (i in a.indices) difference = difference or (a[i].toInt() xor b[i % b.size].toInt())
    return difference == 0
}
