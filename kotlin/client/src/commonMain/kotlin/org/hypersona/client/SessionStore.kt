package org.hypersona.client

/**
 * Where a [Session] keeps itself between two starts of the app. The record holds the refresh token, so whoever reads
 * it can use the connection: keep it in the Keychain on iPhone, and encrypted with a Keystore key on Android, and
 * leave it out of backups.
 *
 * The session calls these from a background thread, one at a time. A store that fails to write leaves the session
 * working in memory.
 */
public interface SessionStore {
    /** The record kept last, or null. */
    public fun read(): String?

    /** Keeps [record] in place of the one before. */
    public fun write(record: String)

    /** Removes the record. */
    public fun clear()
}

/** Keeps the session in memory: the person signs in again after the app was closed. */
public class InMemorySessionStore : SessionStore {
    private var record: String? = null

    override fun read(): String? = record

    override fun write(record: String) {
        this.record = record
    }

    override fun clear() {
        record = null
    }
}
