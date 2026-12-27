package org.hypersona.client

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals

/** Runs against the system's own libraries on each platform. */
class PlatformTest {
    @Test
    fun makesTheChallengeOfRfc7636() {
        val verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"

        assertEquals("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", base64Url(sha256(verifier.encodeToByteArray())))
    }

    @Test
    fun hashesNothing() {
        assertEquals("47DEQpj8HBSa-_TImW-5JCeuQeRkm5NMpJWZG3hSuFU", base64Url(sha256(ByteArray(0))))
    }

    @Test
    fun givesOtherRandomBytesEachTime() {
        assertEquals(32, secureRandom(32).size)
        assertNotEquals(secureRandom(32).toList(), secureRandom(32).toList())
    }

    @Test
    fun hasAnHttpEngine() {
        systemHttpEngine().close()
    }
}
