package uk.m5r.app

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.ColorStateList
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorFilter
import android.graphics.Paint
import android.graphics.PixelFormat
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.addCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts.RequestMultiplePermissions
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.activity.result.contract.ActivityResultContracts.StartActivityForResult
import androidx.core.content.ContextCompat
import androidx.core.graphics.ColorUtils
import androidx.core.graphics.Insets
import androidx.core.graphics.toColorInt
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.isVisible
import androidx.core.view.updatePadding
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** Shows M5R from the server, and does for it what a web page can't. */
class MainActivity : ComponentActivity() {
    private val main = Handler(Looper.getMainLooper())
    private lateinit var root: FrameLayout
    private lateinit var web: WebView
    private lateinit var offline: LinearLayout
    private lateinit var offlineTitle: TextView
    private lateinit var audio: CallAudio
    private val server get() = M5R.saved.server

    /** The page is ready to be told things. */
    private var ready = false
    private val waiting = mutableListOf<JSONObject>()
    private var failed = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
        enableEdgeToEdge()
        audio = CallAudio(this) { tell(JSONObject().put("t", "speaker").put("on", it)) }
        offline = offlineView()
        root = FrameLayout(this)
        root.addView(offline, FrameLayout.LayoutParams(FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
        setContentView(root)
        ViewCompat.setOnApplyWindowInsetsListener(root) { view, insets ->
            val space = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
            view.updatePadding(space.left, space.top, space.right, space.bottom)
            // Used up, or the page would leave the same space free once more.
            WindowInsetsCompat.Builder(insets).setInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime(), Insets.NONE).build()
        }
        onBackPressedDispatcher.addCallback(this) {
            // The page knows what is open. Once nothing is, it sends "background", which must not end a call or stop M5R.
            if (ready && !failed) tell(JSONObject().put("t", "back")) else moveTaskToBack(true)
        }
        createWeb()
        paint(BLACK, BLACK)
        // After being recreated, the old intent was already dealt with.
        if (savedInstanceState == null) handle(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handle(intent)
    }

    override fun onResume() {
        super.onResume()
        if (failed) load()
        LineService.start(this)
    }

    override fun onDestroy() {
        main.removeCallbacksAndMessages(null)
        if (current === this) {
            current = null
            onCall(null)
        }
        web.destroy()
        super.onDestroy()
    }

    private fun handle(intent: Intent) {
        // The lock screen may be in the way. Only for calls, and only until the call is over.
        if (intent.getBooleanExtra(CALL, false)) {
            overLockScreen(true)
            // The caller may give up before the page even hears of it.
            main.postDelayed({ if (LineService.call == null) overLockScreen(false) }, 60_000)
        }
        intent.getStringExtra(ANSWER)?.let { tell(JSONObject().put("t", "answer").put("callId", it)) }
        val link = intent.data?.takeIf { it.scheme == "m5r" }?.schemeSpecificPart?.trim('/', '@')?.lowercase()
        val path = if (link != null && Regex("[a-z0-9.-]{3,253}").matches(link)) "/@$link" else intent.getStringExtra(PATH)
        if (path != null) tell(JSONObject().put("t", "open").put("path", path))
    }

    private fun overLockScreen(on: Boolean) {
        setShowWhenLocked(on)
        setTurnScreenOn(on)
    }

    // --- The page ------------------------------------------------------------------

    @SuppressLint("SetJavaScriptEnabled")
    private fun createWeb() {
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
        web = WebView(this).apply {
            setBackgroundColor(BLACK)
            settings.setSupportZoom(false)
            overScrollMode = View.OVER_SCROLL_NEVER
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.mediaPlaybackRequiresUserGesture = false
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.userAgentString += " M5R-Android/${BuildConfig.VERSION_NAME}"
            webViewClient = Browser()
            webChromeClient = Chrome()
            setDownloadListener { url, _, disposition, type, _ -> download(url, disposition, type) }
            // A call in the background needs the page to keep going.
            setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
        }
        root.addView(web, 0)
        load()
    }

    private fun load() {
        main.removeCallbacks(reload)
        ready = false
        failed = false
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            AlertDialog.Builder(this).setMessage(R.string.old_webview).setPositiveButton("OK") { _, _ -> finish() }.setCancelable(false).show()
            return
        }
        // Only pages from the chosen server get to talk to the app.
        runCatching { WebViewCompat.removeWebMessageListener(web, "m5rNative") }
        WebViewCompat.addWebMessageListener(web, "m5rNative", setOf(server)) { _, message, _, isMainFrame, _ ->
            if (isMainFrame) onMessage(JSONObject(message.data ?: return@addWebMessageListener))
        }
        web.loadUrl(server)
    }
    private val reload = Runnable { load() }

    fun tell(message: JSONObject) {
        if (!ready) waiting += message
        // JSON is valid JavaScript, so this can't be anything but data.
        else web.evaluateJavascript("dispatchEvent(new CustomEvent('m5r-native', { detail: $message }))", null)
    }

    /** Described in web/src/native.ts. */
    private fun onMessage(msg: JSONObject) {
        when (msg.getString("t")) {
            "me" -> onSignedIn(if (msg.isNull("domain")) null else msg.getString("domain"))
            "call" -> onCall(msg.getString("phase").takeIf { it != "idle" }?.let {
                Call(it, msg.optString("callId"), msg.getString("peer"), msg.getString("name"), msg.getBoolean("video"))
            })
            "read" -> M5R.notes.read(msg.getString("chatId"))
            "speaker" -> audio.use(msg.getBoolean("on"))
            "share" -> startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, msg.getString("url")), null))
            "app-settings" -> settings()
            "bars" -> paint(msg.getString("top").toColorInt(), msg.getString("bottom").toColorInt())
            "tick" -> web.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
            "background" -> moveTaskToBack(true)
        }
    }

    private fun onSignedIn(domain: String?) {
        ready = true
        for (message in waiting.toList().also { waiting.clear() }) tell(message)
        val cookie = if (domain == null) null else CookieManager.getInstance().getCookie(server)
        val changed = cookie != M5R.saved.cookie
        M5R.saved.cookie = cookie
        CookieManager.getInstance().flush()
        if (cookie == null) {
            LineService.stop(this)
            M5R.notes.clear()
            return
        }
        if (changed) M5R.saved.since = 0
        LineService.running?.takeIf { changed }?.reconnect() ?: LineService.start(this)
        askForNotifications()
    }

    private fun onCall(call: Call?) {
        val before = LineService.call
        LineService.onCall(call)
        audio.update(call)
        if (call == null && before != null) overLockScreen(false)
        val screenOn = WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
        if (call?.busy == true) window.addFlags(screenOn) else window.clearFlags(screenOn)
    }

    /** The page doesn't reach under the system's bars, so they take the colours it has next to them. */
    private fun paint(top: Int, bottom: Int) {
        root.background = Halves(top, bottom)
        WindowCompat.getInsetsController(window, root).run {
            isAppearanceLightStatusBars = ColorUtils.calculateLuminance(top) > 0.4
            isAppearanceLightNavigationBars = ColorUtils.calculateLuminance(bottom) > 0.4
        }
    }

    private inner class Browser : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (request.isForMainFrame && request.url.toString().startsWith("$server/")) return false
            if (request.url.scheme == "https" || request.url.scheme == "http") try {
                startActivity(Intent(Intent.ACTION_VIEW, request.url))
            } catch (_: ActivityNotFoundException) {
                Toast.makeText(this@MainActivity, "No browser found.", Toast.LENGTH_SHORT).show()
            }
            return true
        }
        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) fail()
        }
        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            // Caddy answers for us while the server is starting.
            if (request.isForMainFrame && response.statusCode >= 500) fail()
        }
        override fun onPageFinished(view: WebView, url: String) {
            if (!failed) showWeb(true)
        }
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            onCall(null)
            root.removeView(view)
            view.destroy()
            createWeb()
            return true
        }
        private fun fail() {
            failed = true
            showWeb(false)
            main.removeCallbacks(reload)
            main.postDelayed(reload, 5000)
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onPermissionRequest(request: PermissionRequest) {
            val wanted = request.resources.mapNotNull { r -> PERMISSIONS[r]?.let { r to it } }
            if (request.origin.toString().trimEnd('/') != server || wanted.isEmpty()) return request.deny()
            askFor(wanted.map { it.second }) {
                val granted = wanted.filter { (_, permission) -> has(permission) }.map { it.first }
                if (granted.isEmpty()) request.deny() else request.grant(granted.toTypedArray())
            }
        }

        override fun onShowFileChooser(view: WebView, done: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
            chosen?.onReceiveValue(null)
            chosen = done
            val intent = Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            pickFiles.launch(intent)
            return true
        }

        override fun onJsAlert(view: WebView, url: String, message: String, result: JsResult) = ask(message, "OK", null, result)
        override fun onJsConfirm(view: WebView, url: String, message: String, result: JsResult) = ask(message, "OK", "Cancel", result)
        override fun onJsBeforeUnload(view: WebView, url: String, message: String, result: JsResult) = ask("You are in a call.", "Hang up", "Stay", result)
        private fun ask(message: String, yes: String, no: String?, result: JsResult): Boolean {
            AlertDialog.Builder(this@MainActivity).setMessage(message)
                .setPositiveButton(yes) { _, _ -> result.confirm() }
                .apply { if (no != null) setNegativeButton(no) { _, _ -> result.cancel() } }
                .setOnCancelListener { result.cancel() }
                .show()
            return true
        }
    }

    // --- Files -----------------------------------------------------------------------

    private var chosen: ValueCallback<Array<Uri>>? = null
    private val pickFiles = registerForActivityResult(StartActivityForResult()) { result ->
        val clip = result.data?.clipData
        val uris = if (clip != null) List(clip.itemCount) { clip.getItemAt(it).uri } else listOfNotNull(result.data?.data)
        // Nobody but the picker may hand us files, least of all our own.
        chosen?.onReceiveValue(uris.filter { it.scheme == "content" }.toTypedArray())
        chosen = null
    }

    private fun download(url: String, disposition: String?, type: String?) {
        if (!url.startsWith("$server/")) return
        val name = URLUtil.guessFileName(url, disposition, type)
        val request = DownloadManager.Request(url.toUri())
            .addRequestHeader("Cookie", CookieManager.getInstance().getCookie(server) ?: return)
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
        getSystemService(DownloadManager::class.java).enqueue(request)
        Toast.makeText(this, "Downloading $name", Toast.LENGTH_SHORT).show()
    }

    // --- Permissions --------------------------------------------------------------------

    private fun has(permission: String) = ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED

    private val permissionQueue = ArrayDeque<Pair<List<String>, () -> Unit>>()
    private val askPermissions: ActivityResultLauncher<Array<String>> = registerForActivityResult(RequestMultiplePermissions()) {
        permissionQueue.removeFirstOrNull()?.second?.invoke()
        permissionQueue.firstOrNull()?.let { launchNext(it.first) }
    }
    private fun launchNext(permissions: List<String>) {
        askPermissions.launch(permissions.toTypedArray())
    }

    /** Android shows one question at a time, and drops the others. */
    private fun askFor(permissions: List<String>, then: () -> Unit) {
        if (permissions.all(::has)) return then()
        permissionQueue += permissions to then
        if (permissionQueue.size == 1) launchNext(permissions)
    }

    private val askNotifications = registerForActivityResult(RequestPermission()) { askForBattery() }
    private fun askForNotifications() {
        if (M5R.saved.askedForBattery || LineService.call != null) return
        if (Build.VERSION.SDK_INT >= 33 && !has(Manifest.permission.POST_NOTIFICATIONS)) askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
        else askForBattery()
    }

    private val unlimited get() = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)

    /** Without this, Android cuts the connection while the phone sleeps. */
    @SuppressLint("BatteryLife")
    private fun askForBattery(again: Boolean = false) {
        if (unlimited || (M5R.saved.askedForBattery && !again)) return
        M5R.saved.askedForBattery = true
        runCatching { startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, "package:$packageName".toUri())) }
    }

    // --- The app's own screens --------------------------------------------------------------

    private fun showWeb(on: Boolean) {
        web.isVisible = on
        offline.isVisible = !on
        if (!on) paint(BLACK, BLACK)
        offlineTitle.text = getString(R.string.unreachable, server.toUri().authority)
    }

    private fun dp(n: Int) = (n * resources.displayMetrics.density).toInt()

    /** The telephone, without a line. */
    private fun offlineView() = LinearLayout(this).apply {
        orientation = LinearLayout.VERTICAL
        setPadding(dp(24), dp(24), dp(24), dp(24))
        visibility = View.GONE
        val picture = ImageView(context).apply { setImageResource(R.drawable.notification); setColorFilter(getColor(R.color.yellow)) }
        addView(picture, LinearLayout.LayoutParams(dp(200), dp(200)).apply { gravity = Gravity.CENTER_HORIZONTAL; bottomMargin = dp(24) })
        offlineTitle = TextView(context).apply { textSize = 26f; setTextColor(Color.WHITE); typeface = Typeface.DEFAULT_BOLD }
        addView(offlineTitle)
        addView(TextView(context).apply { setText(R.string.unreachable_hint); textSize = 17f; setTextColor(0xFFA3AB9B.toInt()); setPadding(0, dp(8), 0, dp(24)) })
        addView(Button(context).apply {
            setText(R.string.app_settings)
            isAllCaps = false
            textSize = 17f
            setTextColor(Color.WHITE)
            background = RippleDrawable(ColorStateList.valueOf(0x33FFFFFF), GradientDrawable().apply { setColor(0xFF282D22.toInt()); cornerRadius = dp(12).toFloat() }, null)
            setOnClickListener { settings() }
        }, LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, dp(56)))
    }

    private fun settings() {
        val field = EditText(this).apply {
            setText(server.removePrefix("https://"))
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            isSingleLine = true
        }
        val label = TextView(this).apply { setText(R.string.server); labelFor = View.generateViewId().also { field.id = it } }
        val form = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(24), dp(16), dp(24), 0)
            addView(label)
            addView(field)
            if (!unlimited) {
                addView(TextView(context).apply { setText(R.string.battery_hint); setPadding(0, dp(16), 0, 0) })
                addView(Button(context).apply { setText(R.string.battery); setOnClickListener { askForBattery(again = true) } })
            }
        }
        val dialog = AlertDialog.Builder(this).setTitle(R.string.app_settings).setView(form)
            .setPositiveButton("Save", null).setNegativeButton("Cancel", null).show()
        val save = dialog.getButton(AlertDialog.BUTTON_POSITIVE)
        save.setOnClickListener { // Set here, so that a wrong address keeps the dialog open.
            val typed = field.text.toString()
            val origin = serverOrigin(typed)
            if (origin == server) return@setOnClickListener dialog.dismiss()
            save.isEnabled = false
            thread {
                val found = origin != null && isM5R(origin)
                main.post {
                    save.isEnabled = true
                    if (!found) return@post field.setError("There is no M5R server at $typed.")
                    dialog.dismiss()
                    M5R.saved.server = origin!!
                    web.clearHistory()
                    load() // Signs in or out from there, through the "me" message.
                }
            }
        }
    }

    private fun isM5R(origin: String) = runCatching {
        val http = M5R.http.newBuilder().callTimeout(8, TimeUnit.SECONDS).build()
        http.newCall(Request.Builder().url("$origin/api/info").build()).execute().use { JSONObject(it.body.string()).has("pushKey") }
    }.getOrDefault(false)

    companion object {
        const val ANSWER = "answer"
        const val CALL = "call"
        const val PATH = "path"
        /** The telephone's body. `--body` in web/src/desk/desk.css. */
        private const val BLACK = 0xFF0B0D08.toInt()
        private val PERMISSIONS = mapOf(
            PermissionRequest.RESOURCE_AUDIO_CAPTURE to Manifest.permission.RECORD_AUDIO,
            PermissionRequest.RESOURCE_VIDEO_CAPTURE to Manifest.permission.CAMERA,
        )
        @SuppressLint("StaticFieldLeak") // Cleared in onDestroy.
        var current: MainActivity? = null
            private set
    }
}

private class Halves(private val top: Int, private val bottom: Int) : Drawable() {
    private val paint = Paint()
    override fun draw(canvas: Canvas) {
        val (width, height) = bounds.width().toFloat() to bounds.height().toFloat()
        canvas.drawRect(0f, 0f, width, height / 2, paint.apply { color = top })
        canvas.drawRect(0f, height / 2, width, height, paint.apply { color = bottom })
    }
    override fun setAlpha(alpha: Int) = Unit
    override fun setColorFilter(filter: ColorFilter?) = Unit
    @Deprecated("Deprecated in Java")
    override fun getOpacity() = PixelFormat.OPAQUE
}
