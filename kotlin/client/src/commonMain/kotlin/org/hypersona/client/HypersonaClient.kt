package org.hypersona.client

import io.ktor.client.engine.HttpClientEngine
import kotlin.time.Clock

/**
 * Hypersona for a phone app: one [session], and the person's data once it is connected. Make one for the whole app.
 */
public class HypersonaClient internal constructor(
    config: HypersonaConfig,
    store: SessionStore,
    engine: HttpClientEngine,
    clock: Clock,
) {
    private val http = Http(engine)

    public val session: Session = Session(config, store, http, clock)
    public val todos: Todos = Todos(Lws(session, http), config, clock)

    /** Keeps the session in [store] between two starts of the app. */
    public constructor(config: HypersonaConfig, store: SessionStore) : this(config, store, systemHttpEngine(), Clock.System)

    /** Closes the connections. The client cannot be used after it; the person stays signed in. */
    public fun close(): Unit = http.close()
}
