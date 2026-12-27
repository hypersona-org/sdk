package org.hypersona.sample

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import kotlinx.coroutines.MainScope
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.hypersona.client.HypersonaClient
import org.hypersona.client.HypersonaConfig
import org.hypersona.client.HypersonaException
import org.hypersona.client.InMemorySessionStore
import org.hypersona.client.Todo
import org.hypersona.client.Todos

private val hypersona = HypersonaClient(
    HypersonaConfig(
        issuer = "https://app.hypersona.org",
        clientId = "https://app.hypersona.org/clients/example/todos",
        redirectUri = "org.hypersona.app.example.todos:/callback",
        access = listOf(Todos.access("Shows and changes your to-dos")),
    ),
    // A real app keeps the session encrypted with a Keystore key.
    InMemorySessionStore(),
)

/** Signs in, then adds, ticks off and deletes one to-do. */
class TodoActivity : Activity() {
    private val scope = MainScope()
    private lateinit var status: TextView
    private var todo: Todo? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        status = TextView(this)
        val screen = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            fitsSystemWindows = true
            addView(status)
        }
        screen.addAction(R.string.connect) {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(hypersona.session.start())))
        }
        screen.addAction(R.string.add) { show(hypersona.todos.create(getString(R.string.plants))) }
        screen.addAction(R.string.done) { todo?.let { show(hypersona.todos.update(it, it.name, done = true)) } }
        screen.addAction(R.string.delete) {
            todo?.let { hypersona.todos.delete(it) }
            todo = null
            status.setText(R.string.deleted)
        }
        setContentView(screen)
        finishSignIn(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        finishSignIn(intent)
    }

    override fun onDestroy() {
        scope.cancel()
        super.onDestroy()
    }

    private fun finishSignIn(intent: Intent) {
        val callback = intent.data?.toString() ?: return
        run { status.text = getString(R.string.connected, hypersona.session.complete(callback).name.orEmpty()) }
    }

    private fun show(next: Todo) {
        todo = next
        status.text = getString(if (next.isDone) R.string.state_done else R.string.state_open, next.name)
    }

    private fun LinearLayout.addAction(label: Int, action: suspend () -> Unit) {
        addView(Button(context).apply {
            setText(label)
            setOnClickListener { run(action) }
        })
    }

    /** Runs a call to Hypersona and shows what went wrong, in the server's own words. */
    private fun run(action: suspend () -> Unit) {
        scope.launch {
            try {
                action()
            } catch (error: HypersonaException) {
                status.text = error.message
            }
        }
    }
}
