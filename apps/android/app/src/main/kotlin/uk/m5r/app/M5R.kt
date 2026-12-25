package uk.m5r.app

import android.app.Application
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.content.edit
import okhttp3.OkHttpClient
import java.net.URI

class M5R : Application() {
    override fun onCreate() {
        super.onCreate()
        saved = Saved(this)
        notes = Notes(this)
    }

    companion object {
        lateinit var saved: Saved
        lateinit var notes: Notes
        val http by lazy { OkHttpClient() }
    }
}

/** What the app remembers. The page keeps its own things in the WebView. */
class Saved(context: Context) {
    private val prefs = context.getSharedPreferences("m5r", Context.MODE_PRIVATE)

    var server: String
        get() = prefs.getString("server", null) ?: "https://twitter.democrat"
        set(value) = prefs.edit { putString("server", value) }

    /** Signs the background connection in. null while signed out. */
    var cookie: String?
        get() = prefs.getString("cookie", null)
        set(value) = prefs.edit { putString("cookie", value) }

    /** The server's clock when we last heard from it. */
    var since: Long
        get() = prefs.getLong("since", 0)
        set(value) = prefs.edit { putLong("since", value) }

    var askedForBattery: Boolean
        get() = prefs.getBoolean("askedForBattery", false)
        set(value) = prefs.edit { putBoolean("askedForBattery", value) }
}

/** "m5r.example.com" → "https://m5r.example.com", or null. */
fun serverOrigin(typed: String): String? {
    val text = typed.trim()
    val local = Regex("^(http://)?localhost(:|/|$)").containsMatchIn(text)
    val full = if (Regex("^https?://").containsMatchIn(text)) text else (if (local) "http://" else "https://") + text
    val uri = runCatching { URI(full) }.getOrNull() ?: return null
    if (uri.host == null || (uri.scheme != "https" && !local)) return null
    return "${uri.scheme}://${uri.host.lowercase()}" + if (uri.port == -1) "" else ":${uri.port}"
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) LineService.start(context)
    }
}
