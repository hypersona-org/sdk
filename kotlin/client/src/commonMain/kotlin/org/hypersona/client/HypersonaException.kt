package org.hypersona.client

/**
 * A request that did not work. The message never holds an authorization code, a verifier, a state or a token.
 *
 * @property code what went wrong: the server's own code, such as `invalid_grant`, `consent_required` or
 *   `quota_exceeded`, or one of [ErrorCodes].
 * @property status the HTTP status, when the server answered.
 * @property retryAfterSeconds how long the server asks to wait before the next try.
 */
public class HypersonaException internal constructor(
    public val code: String,
    message: String,
    public val status: Int? = null,
    public val retryAfterSeconds: Int? = null,
) : Exception(message)

/** The codes this library gives itself, beside the server's own. */
public object ErrorCodes {
    /** No answer: no network, a timeout or a broken connection. Trying again later can work. */
    public const val UNREACHABLE: String = "unreachable"

    /** Nobody is signed in, or the server ended the connection: start a sign-in. */
    public const val LOGIN_REQUIRED: String = "login_required"

    /** The app asked for something that cannot be right, such as an empty name. */
    public const val INVALID_REQUEST: String = "invalid_request"

    /** The callback does not belong to the sign-in this session started. */
    public const val STATE_MISMATCH: String = "state_mismatch"

    /** The server's metadata is missing or is not safe to use. */
    public const val DISCOVERY_FAILED: String = "discovery_failed"

    /** The server answered something this library cannot use. */
    public const val INVALID_RESPONSE: String = "invalid_response"

    /** The document changed since it was read: read it again and repeat the change. */
    public const val CHANGED: String = "changed"

    /** The document is not a to-do this version of the library can read. */
    public const val UNREADABLE: String = "unreadable"

    /** The server gave an error without a code. */
    public const val SERVER_ERROR: String = "server_error"
}
