package uk.m5r.app

import android.Manifest
import android.app.AlarmManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject

data class Call(val phase: String, val callId: String, val peer: String, val name: String, val video: Boolean, val dark: Boolean) {
    val busy get() = phase == "outgoing" || phase == "live"
}

/**
 * Keeps a connection to the server open while the app is closed, so that calls
 * ring and messages arrive without a push service. The messages on it are
 * described as `Alert` in server/src/protocol.ts.
 *
 * During a call it also holds on to the microphone and camera, which Android
 * would otherwise cut off when the app leaves the screen.
 */
class LineService : Service() {
    private val main = Handler(Looper.getMainLooper())
    private val alarms by lazy { getSystemService(AlarmManager::class.java) }
    private val wakeLock by lazy { getSystemService(PowerManager::class.java).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "m5r:alert") }
    private var socket: WebSocket? = null
    private var online = false
    private var attempt = 0
    /** Counts time asleep, unlike the Handler's clock. */
    private var lastHeard = 0L
    private val retry = Runnable { connect() }
    private val watchdog = Runnable { checkAlive() }

    private val networkWatcher = object : ConnectivityManager.NetworkCallback() {
        // Also called right after registering, and when moving between Wi-Fi and mobile data.
        override fun onAvailable(network: Network) = main.run { post { reconnect() }; Unit }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        running = this
        show()
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networkWatcher)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        show()
        if (M5R.saved.cookie == null) {
            stopSelf()
            return START_NOT_STICKY
        }
        val callId = intent?.getStringExtra(CALL_ID).orEmpty()
        when (intent?.action) {
            DECLINE -> {
                M5R.notes.stopRinging(callId)
                socket?.send(JSONObject().put("type", "decline").put("callId", callId).toString())
            }
            HANG_UP -> MainActivity.current?.tell(JSONObject().put("t", "hangup"))
            else -> checkAlive()
        }
        scheduleCheck()
        return START_STICKY
    }

    override fun onDestroy() {
        running = null
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networkWatcher)
        main.removeCallbacksAndMessages(null)
        drop()
        alarms.cancel(checkIntent())
        super.onDestroy()
    }

    // --- The connection -----------------------------------------------------------

    private fun connect() {
        main.removeCallbacks(retry)
        drop()
        val (server, cookie) = M5R.saved.server to (M5R.saved.cookie ?: return stopSelf())
        val request = Request.Builder().url("$server/ws/alerts?since=${M5R.saved.since}").header("Cookie", cookie).build()
        heard()
        socket = M5R.http.newWebSocket(request, object : WebSocketListener() {
            // These arrive on OkHttp's thread. Whatever comes from a socket we already dropped is ignored.
            private fun onMain(webSocket: WebSocket, work: () -> Unit) {
                wakeLock.acquire(10_000)
                main.post { if (webSocket === socket) work() }
            }
            override fun onMessage(webSocket: WebSocket, text: String) = onMain(webSocket) { onAlert(webSocket, JSONObject(text)) }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) = onMain(webSocket) { onDown(signedOut = code == 4001) }
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                Log.i(TAG, "connection lost: $t")
                onMain(webSocket) { onDown(signedOut = response?.code == 401) }
            }
        })
    }

    private fun drop() {
        socket?.cancel()
        socket = null
        setOnline(false)
        main.removeCallbacks(watchdog)
    }

    private fun onDown(signedOut: Boolean) {
        drop()
        if (signedOut) {
            M5R.saved.cookie = null
            M5R.notes.stopRinging()
            return stopSelf()
        }
        val delay = minOf(MAX_RETRY, 1000L shl minOf(attempt++, 10))
        main.postDelayed(retry, delay + (0..1000).random())
    }

    fun reconnect() {
        attempt = 0
        connect()
    }

    private fun heard() {
        lastHeard = SystemClock.elapsedRealtime()
        main.removeCallbacks(watchdog)
        main.postDelayed(watchdog, SILENCE_LIMIT)
    }

    private fun checkAlive() {
        if (socket == null || SystemClock.elapsedRealtime() - lastHeard >= SILENCE_LIMIT) reconnect()
    }

    private fun checkIntent(): PendingIntent =
        PendingIntent.getForegroundService(this, 0, Intent(this, LineService::class.java).setAction("check"), PendingIntent.FLAG_IMMUTABLE)

    /** While the phone sleeps, our own timers stand still. This one doesn't. */
    private fun scheduleCheck() =
        alarms.setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + CHECK_EVERY, checkIntent())

    private fun onAlert(socket: WebSocket, alert: JSONObject) {
        heard()
        M5R.saved.since = alert.getLong("now")
        when (alert.getString("type")) {
            "hello" -> {
                attempt = 0
                setOnline(true)
                // If it is still ringing, the server is about to say so again.
                if (call?.phase != "incoming") M5R.notes.stopRinging()
            }
            "ping" -> socket.send("""{"type":"pong"}""")
            "call" -> M5R.notes.ring(alert.getString("callId"), alert.getString("from"), alert.getString("name"), alert.getBoolean("video"))
            "call-over" -> {
                val callId = alert.getString("callId")
                M5R.notes.stopRinging(callId)
                if (alert.getBoolean("missed")) M5R.notes.missed(callId, alert.getString("from"), alert.getString("name"))
            }
            "message" -> M5R.notes.message(alert.getString("chatId"), alert.getString("title"), alert.getString("body"))
        }
    }

    // --- The permanent notification ---------------------------------------------------

    private fun setOnline(value: Boolean) {
        if (online == value) return
        online = value
        show()
    }

    fun show() {
        val current = call?.takeIf { it.busy }
        val note = current?.let { M5R.notes.talking(it.peer, it.name, it.video) } ?: M5R.notes.waiting(online)
        var types = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
        val basic = types
        if (current != null && Build.VERSION.SDK_INT >= 30) {
            if (allowed(Manifest.permission.RECORD_AUDIO)) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
            if (current.video && allowed(Manifest.permission.CAMERA)) types = types or ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        }
        try {
            ServiceCompat.startForeground(this, Notes.LINE_ID, note, types)
        } catch (e: SecurityException) {
            // Only allowed while the app is on screen. The call goes on, but may go silent in the background.
            Log.w(TAG, "no microphone in the background", e)
            ServiceCompat.startForeground(this, Notes.LINE_ID, note, basic)
        }
    }

    private fun allowed(permission: String) = ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    companion object {
        const val DECLINE = "decline"
        const val HANG_UP = "hang-up"
        const val CALL_ID = "callId"
        private const val TAG = "M5R"
        /** The server pings every 60 seconds. */
        private const val SILENCE_LIMIT = 150_000L
        private const val CHECK_EVERY = 15 * 60_000L
        private const val MAX_RETRY = 5 * 60_000L

        var running: LineService? = null
            private set

        /** The call on the page, if any. */
        var call: Call? = null
            private set

        fun start(context: Context) {
            if (M5R.saved.cookie == null) return
            ContextCompat.startForegroundService(context, Intent(context, LineService::class.java))
        }

        fun stop(context: Context) = context.stopService(Intent(context, LineService::class.java))

        fun onCall(next: Call?) {
            val before = call
            call = next
            when {
                // Usually ringing already. This covers the background connection being down.
                next?.phase == "incoming" -> M5R.notes.ring(next.callId, next.peer, next.name, next.video)
                // A page that is still starting has no call either, but that says nothing about the ringing.
                next != null || before?.phase == "incoming" -> M5R.notes.stopRinging()
            }
            running?.show()
        }
    }
}
