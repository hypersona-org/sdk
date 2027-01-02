package org.hypersona.client

import io.ktor.client.engine.mock.respond
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.Url
import io.ktor.http.headersOf
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.add
import kotlinx.serialization.json.addJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonArray
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class SessionTest {
    private val phone = Phone()
    private val server = phone.server
    private val session = phone.session

    private suspend fun codeOf(block: suspend () -> Unit): String = assertFailsWith<HypersonaException> { block() }.code

    @Test
    fun pushesTheRequestAndOpensAnAddressWithAReferenceOnly() = runTest {
        val address = Url(session.start())

        assertEquals("/oauth/authorize", address.encodedPath)
        assertEquals(setOf("client_id", "request_uri"), address.parameters.names())
        val form = server.sent("/oauth/par").single().form
        assertEquals("code", form["response_type"])
        assertEquals(REDIRECT_URI, form["redirect_uri"])
        assertEquals("S256", form["code_challenge_method"])
        assertEquals("openid", form["scope"])
        assertNull(form["login_hint"])
        assertNull(form["prompt"])
        assertEquals(
            """[{"type":"https://hypersona.org/ns/rar#persona-data",""" +
                """"datatypes":["https://hypersona.org/shapehub/todo@1.0.0#Todo"],""" +
                """"actions":["read","create","modify","delete"],"purpose":"Shows your to-dos"}]""",
            form["authorization_details"],
        )
    }

    @Test
    fun everySignInHasItsOwnSecrets() = runTest {
        session.start()
        session.start()

        val (first, second) = server.sent("/oauth/par").map { it.form }
        listOf("state", "nonce", "code_challenge").forEach { assertNotEquals(first[it], second[it]) }
    }

    @Test
    fun signsInAndKnowsThePersonaAndItsStorage() = runTest {
        val connection = phone.signIn()

        assertEquals("$BASE/cid/persona-1", connection.subject)
        assertEquals("${ROOT}storage", connection.storage)
        assertEquals("Work", connection.name)
        assertEquals(connection.storage, session.connection?.storage)
        assertEquals("access-3", session.authorize().token)
    }

    @Test
    fun refusesACallbackWithAnotherStateAndKeepsTheSignInOpen() = runTest {
        val callback = server.approve(session.start())

        val forged = callback.replace(Regex("state=[^&]*"), "state=forged")
        assertEquals(ErrorCodes.STATE_MISMATCH, codeOf { session.complete(forged) })
        assertEquals(ErrorCodes.STATE_MISMATCH, codeOf { session.complete("$callback&state=forged") })
        assertTrue(server.sent("/oauth/token").isEmpty())
        session.complete(callback)
    }

    @Test
    fun aCallbackThatCannotBeReadLeavesTheSignInOpen() = runTest {
        val callback = server.approve(session.start())

        for (query in listOf("?state=%", "?code=%", "?%", "?a=%e", "?a=%zz", "", "?")) {
            assertEquals(ErrorCodes.STATE_MISMATCH, codeOf { session.complete(REDIRECT_URI + query) }, query)
        }
        session.complete(callback)
    }

    @Test
    fun aCallbackWorksOnce() = runTest {
        val callback = server.approve(session.start())
        session.complete(callback)

        assertEquals(ErrorCodes.STATE_MISMATCH, codeOf { session.complete(callback) })
        assertEquals(1, server.sent("/oauth/token").size)
    }

    @Test
    fun refusesACallbackOfAnotherServerOrOfNone() = runTest {
        for (iss in listOf("&iss=https%3A%2F%2Fevil.test", "")) {
            val callback = server.approve(session.start()).substringBefore("&iss=") + iss
            assertEquals(ErrorCodes.STATE_MISMATCH, codeOf { session.complete(callback) })
        }
        assertTrue(server.sent("/oauth/token").isEmpty())
    }

    @Test
    fun saysThatThePersonDeclined() = runTest {
        val callback = server.approve(session.start()).replace(Regex("code=[^&]*"), "error=access_denied")

        assertEquals("access_denied", codeOf { session.complete(callback) })
        assertNull(session.connection)
    }

    @Test
    fun aCallbackWithoutACodeIsRefused() = runTest {
        val callback = server.approve(session.start()).replace(Regex("code=[^&]*&"), "")

        assertEquals(ErrorCodes.INVALID_RESPONSE, codeOf { session.complete(callback) })
    }

    @Test
    fun refusesAnIdTokenThatIsNotForThisSignIn() = runTest {
        val wrong = listOf("nonce" to "other", "iss" to "https://evil.test", "aud" to "another-app", "sub" to "")
        for ((claim, value) in wrong) {
            server.claims = { put(claim, value) }
            assertEquals(ErrorCodes.INVALID_RESPONSE, codeOf { phone.signIn() }, claim)
            assertNull(session.connection)
        }
        server.tokenResponse = { put("id_token", "not.base64!.x") }
        assertEquals(ErrorCodes.INVALID_RESPONSE, codeOf { phone.signIn() })
    }

    @Test
    fun acceptsAListOfAudiences() = runTest {
        server.claims = { putJsonArray("aud") { add("other"); add(CLIENT_ID) } }

        assertNotNull(phone.signIn())
    }

    @Test
    fun neverShowsAPersonsNameAsThePersonas() = runTest {
        server.claims = {
            put("https://hypersona.org/ns/claims#persona_name", JsonNull)
            put("name", "Ada Example")
        }
        assertNull(phone.signIn().name)
    }

    @Test
    fun readsTodaysNameBeforeTheEarlierOne() = runTest {
        server.claims = { put("https://hypersona.app/ns/claims#persona_name", "Earlier") }
        server.tokenResponse = { storages(PERSONA_DATA to ROOT, EARLIER_PERSONA_DATA to ROOT) }
        val connection = phone.signIn()
        assertEquals("Work", connection.name)
        assertEquals("${ROOT}storage", session.authorize().storage)

        // The two may not name different storages.
        server.tokenResponse = { storages(PERSONA_DATA to ROOT, EARLIER_PERSONA_DATA to "$BASE/p/persona-2/") }
        assertEquals(ErrorCodes.INVALID_RESPONSE, codeOf { phone.signIn() })
    }

    @Test
    fun signsInAtAServerThatKnowsTheEarlierNamesOnly() = runTest {
        server.earlierNamesOnly = true
        assertEquals("Work", phone.signIn().name)
        assertEquals("${ROOT}storage", session.authorize().storage)
        val asked = server.sent("/oauth/par").single().form["authorization_details"].orEmpty()
        assertTrue(""""type":"https://hypersona.app/ns/rar#persona-data"""" in asked && "hypersona.org/ns/rar" !in asked)
    }

    private fun JsonObjectBuilder.storages(vararg each: Pair<String, String>) {
        putJsonArray("authorization_details") {
            each.forEach { (type, location) ->
                addJsonObject {
                    put("type", type)
                    putJsonArray("locations") { add(location) }
                }
            }
        }
    }

    @Test
    fun refusesAStorageOnAnotherServer() = runTest {
        for (location in listOf("https://evil.test/p/1/", "$BASE/p/1", "$BASE@evil.test/p/1/", "$BASE/p/1/?x=/")) {
            server.tokenResponse = {
                putJsonArray("authorization_details") {
                    addJsonObject {
                        put("type", PERSONA_DATA)
                        putJsonArray("locations") { add(location) }
                    }
                }
            }
            assertEquals(ErrorCodes.INVALID_RESPONSE, codeOf { phone.signIn() }, location)
        }
    }

    @Test
    fun findsTheStorageInTheIdentifierDocumentWhenTheTokenNamesNone() = runTest {
        server.tokenResponse = { put("authorization_details", JsonNull) }
        var endpoint = "${ROOT}storage"
        server.instead = { seen ->
            if (seen.url != "$BASE/cid/persona-1") {
                null
            } else {
                assertNull(seen.header("Authorization"))
                with(server) {
                    json {
                        put("id", "$BASE/cid/persona-1")
                        putJsonArray("service") {
                            addJsonObject { put("type", "https://www.w3.org/ns/lws#OpenIdProvider"); put("serviceEndpoint", BASE) }
                            addJsonObject {
                                putJsonArray("type") { add("https://www.w3.org/ns/lws#Storage") }
                                put("serviceEndpoint", endpoint)
                            }
                        }
                    }
                }
            }
        }
        assertEquals("${ROOT}storage", phone.signIn().storage)

        endpoint = "https://evil.test/p/1/storage"
        assertEquals(ErrorCodes.DISCOVERY_FAILED, codeOf { phone.signIn() })
    }

    @Test
    fun refusesMetadataThatPointsAwayFromTheServer() = runTest {
        val wrong = listOf("issuer", "authorization_endpoint", "token_endpoint", "pushed_authorization_request_endpoint", "revocation_endpoint")
        for (name in wrong) {
            server.metadata = { put(name, "https://evil.test/x") }
            assertEquals(ErrorCodes.DISCOVERY_FAILED, codeOf { session.start() }, name)
        }
        server.metadata = { putJsonArray("code_challenge_methods_supported") { add("plain") } }
        assertEquals(ErrorCodes.DISCOVERY_FAILED, codeOf { session.start() })
        assertTrue(server.sent("/oauth/par").isEmpty())
    }

    @Test
    fun followsNoRedirect() = runTest {
        server.instead = { seen ->
            if (seen.url.endsWith("/oauth/par")) {
                respond("", HttpStatusCode.TemporaryRedirect, headersOf(HttpHeaders.Location, "https://evil.test/par"))
            } else {
                null
            }
        }
        codeOf { session.start() }
        assertTrue(server.seen.none { "evil.test" in it.url })
    }

    @Test
    fun refusesAnUnsafeServerAddressOrAnEmptyRequest() = runTest {
        for (issuer in listOf("http://hypersona.example", "hypersona.org", "https://a.test\\@b.test", "https://hypersona.org?x=1")) {
            val config = HypersonaConfig(issuer, CLIENT_ID, REDIRECT_URI, listOf(Todos.access(null)))
            assertEquals(ErrorCodes.INVALID_REQUEST, codeOf { Phone(server, config = config).session.start() }, issuer)
        }
        val none = listOf(emptyList(), listOf(AccessRequest(emptyList(), setOf(Action.READ))), listOf(Todos.access("a"), Todos.access("b")))
        for (access in none) {
            assertEquals(ErrorCodes.INVALID_REQUEST, codeOf { Phone(server, config = config(access)).session.start() })
        }
        assertTrue(server.seen.isEmpty())
    }

    @Test
    fun passesOnTheServersReasonAndNeverASecret() = runTest {
        server.instead = { seen ->
            if (seen.url.endsWith("/oauth/par")) with(server) { json(HttpStatusCode.BadRequest) { put("error", "invalid_redirect_uri") } } else null
        }
        val refused = assertFailsWith<HypersonaException> { session.start() }
        assertEquals("invalid_redirect_uri", refused.code)
        assertEquals(400, refused.status)

        server.instead = null
        val callback = server.approve(session.start())
        server.instead = { seen ->
            if (seen.url.endsWith("/oauth/token")) with(server) { json(HttpStatusCode.BadRequest) { put("error", "bad code ${seen.form["code"]}") } } else null
        }
        val error = assertFailsWith<HypersonaException> { session.complete(callback) }
        assertEquals(ErrorCodes.SERVER_ERROR, error.code)
        assertFalse("code-" in error.message.orEmpty())
    }

    @Test
    fun refreshesOnceForRequestsThatComeTogether() = runTest {
        phone.signIn()
        phone.fiveMinutesLater()

        val tokens = List(5) { async { session.authorize().token } }.awaitAll()

        assertEquals(1, tokens.distinct().size)
        assertEquals(2, server.sent("/oauth/token").size)
        assertEquals("refresh_token", server.sent("/oauth/token").last().form["grant_type"])
        phone.fiveMinutesLater()
        assertNotEquals(tokens.first(), session.authorize().token)
    }

    @Test
    fun aRefusedRefreshEndsTheConnectionAndRemembersThePersona() = runTest {
        phone.signIn()
        phone.fiveMinutesLater()
        server.instead = { seen ->
            if (seen.url.endsWith("/oauth/token")) with(server) { json(HttpStatusCode.BadRequest) { put("error", "invalid_grant") } } else null
        }
        assertEquals(ErrorCodes.LOGIN_REQUIRED, codeOf { session.authorize() })
        assertNull(session.connection)

        server.instead = null
        session.start()
        assertEquals("${ROOT}storage", server.sent("/oauth/par").last().form["login_hint"])
    }

    @Test
    fun namesTheStorageInUseSinceTheSubjectCanBeThePerson() = runTest {
        val work = "$BASE/p/persona-2/"
        server.claims = { put("sub", "$BASE/cid/person-1") }
        phone.signIn()

        val switch = session.start(choosePersona = true)
        val asked = server.sent("/oauth/par").last().form
        assertEquals("${ROOT}storage", asked["login_hint"])
        assertEquals("select_account", asked["prompt"])

        server.tokenResponse = {
            putJsonArray("authorization_details") {
                addJsonObject {
                    put("type", PERSONA_DATA)
                    putJsonArray("locations") { add(work) }
                }
            }
        }
        val connection = session.complete(server.approve(switch))
        assertEquals("$BASE/cid/person-1", connection.subject)

        // Another start of the app, with the same store.
        Phone(server, phone.store).session.start()
        val again = server.sent("/oauth/par").last().form
        assertEquals("${work}storage", again["login_hint"])
        assertNull(again["prompt"])
    }

    @Test
    fun noNetworkOrAServerErrorKeepsTheConnection() = runTest {
        phone.signIn()
        phone.fiveMinutesLater()
        server.offlineAt("/oauth/token")
        assertEquals(ErrorCodes.UNREACHABLE, codeOf { session.authorize() })

        for (status in listOf(HttpStatusCode.ServiceUnavailable, HttpStatusCode.TooManyRequests)) {
            server.instead = { seen -> if (seen.url.endsWith("/oauth/token")) respond("", status) else null }
            assertEquals(ErrorCodes.SERVER_ERROR, codeOf { session.authorize() })
        }
        assertNotNull(session.connection)
        server.instead = null
        session.authorize()
    }

    @Test
    fun aScreenThatClosesDoesNotLoseTheRefreshedToken() = runTest {
        phone.signIn()
        phone.fiveMinutesLater()
        val reached = CompletableDeferred<Unit>()
        val answer = CompletableDeferred<Unit>()
        server.instead = { seen ->
            if (seen.url.endsWith("/oauth/token")) {
                reached.complete(Unit)
                answer.await()
            }
            null
        }
        val screen = launch { session.authorize() }
        reached.await()
        screen.cancel()
        answer.complete(Unit)
        screen.join()

        session.authorize()
        assertEquals(2, server.sent("/oauth/token").size)
    }

    @Test
    fun signingOutForgetsEverythingAndRevokes() = runTest {
        phone.signIn()
        session.disconnect()

        assertNull(session.connection)
        assertNull(phone.store.read())
        val form = server.sent("/oauth/revoke").single().form
        assertEquals("refresh-3", form["token"])
        assertEquals("refresh_token", form["token_type_hint"])
        assertEquals(ErrorCodes.LOGIN_REQUIRED, codeOf { session.authorize() })
        session.start()
        assertNull(server.sent("/oauth/par").last().form["login_hint"])
    }

    @Test
    fun aScreenThatClosesDoesNotStopTheSignOut() = runTest {
        for ((path, lapsed) in listOf("/oauth/token" to true, "/oauth/revoke" to false)) {
            server.instead = null
            phone.signIn()
            if (lapsed) phone.fiveMinutesLater()
            val revoked = server.sent("/oauth/revoke").size
            val reached = CompletableDeferred<Unit>()
            val answer = CompletableDeferred<Unit>()
            server.instead = { seen ->
                if (seen.url.endsWith(path)) {
                    reached.complete(Unit)
                    answer.await()
                }
                null
            }
            // The refresh holds the turn, so the sign-out has to wait for it.
            val refresh = launch { session.authorize() }
            if (lapsed) reached.await()
            val screen = launch { session.disconnect() }
            if (lapsed) testScheduler.runCurrent() else reached.await()
            screen.cancel()
            answer.complete(Unit)
            refresh.join()
            screen.join()

            assertNull(session.connection, path)
            assertNull(phone.store.read(), path)
            assertEquals(revoked + 1, server.sent("/oauth/revoke").size, path)
        }
    }

    @Test
    fun aScreenThatIsAlreadyClosingStillSignsOut() = runTest {
        phone.signIn()
        launch {
            coroutineContext.cancel()
            session.disconnect()
        }.join()

        assertNull(session.connection)
        assertEquals(1, server.sent("/oauth/revoke").size)
    }

    @Test
    fun closingEndsTheHttpEngineToo() = runTest {
        phone.client.close()

        assertFalse(server.engine.isActive)
    }

    @Test
    fun signsOutWithoutANetwork() = runTest {
        phone.signIn()
        server.offlineAt("/oauth/revoke")
        session.disconnect()

        assertNull(session.connection)
        assertNull(phone.store.read())
    }

    @Test
    fun signingOutDuringARefreshStaysSignedOut() = runTest {
        phone.signIn()
        phone.fiveMinutesLater()
        val reached = CompletableDeferred<Unit>()
        val answer = CompletableDeferred<Unit>()
        server.instead = { seen ->
            if (seen.url.endsWith("/oauth/token")) {
                reached.complete(Unit)
                answer.await()
            }
            null
        }
        val request = launch { session.authorize() }
        reached.await()
        val leaving = launch { session.disconnect() }
        answer.complete(Unit)
        request.join()
        leaving.join()

        assertNull(session.connection)
        assertEquals("refresh-4", server.sent("/oauth/revoke").single().form["token"])
    }

    @Test
    fun comesBackAfterARestart() = runTest {
        val callback = server.approve(session.start())
        Phone(server, phone.store).session.complete(callback)

        val restarted = Phone(server, phone.store)
        assertEquals("Work", restarted.session.connection?.name)
        restarted.fiveMinutesLater()
        restarted.session.authorize()
    }

    @Test
    fun usesNoRecordOfAnotherServerOrAppAndNoBrokenOne() = runTest {
        phone.signIn()
        val record = assertNotNull(phone.store.read())
        val other = listOf(
            HypersonaConfig("https://other.test", CLIENT_ID, REDIRECT_URI, listOf(Todos.access(null))),
            HypersonaConfig(BASE, "another-app", REDIRECT_URI, listOf(Todos.access(null))),
        )
        other.forEach { assertNull(Phone(server, phone.store, it).session.connection) }

        val moved = record.replace("$BASE/oauth/token", "https://evil.test/token")
        assertNotEquals(record, moved)
        for (kept in listOf(moved, record.replace("${ROOT}storage", "https://evil.test/storage"), "{", "[]")) {
            assertNull(Phone(server, InMemorySessionStore().apply { write(kept) }).session.connection, kept)
        }
    }

    @Test
    fun worksInMemoryWhenTheStoreFails() = runTest {
        val broken = object : SessionStore {
            override fun read(): String = error("locked")
            override fun write(record: String): Unit = error("locked")
            override fun clear(): Unit = error("locked")
        }
        assertEquals("Work", Phone(server, broken).signIn().name)
    }

    @Test
    fun aTokenWithoutARefreshTokenEndsWithItsTime() = runTest {
        server.tokenResponse = { put("refresh_token", JsonPrimitive("")) }
        phone.signIn()
        session.authorize()
        phone.fiveMinutesLater()

        assertEquals(ErrorCodes.LOGIN_REQUIRED, codeOf { session.authorize() })
    }
}
