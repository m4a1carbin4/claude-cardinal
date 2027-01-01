package dev.cardinal.stage

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.util.Log
import android.webkit.PermissionRequest
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.widget.EditText
import androidx.activity.addCallback
import androidx.activity.result.contract.ActivityResultContracts.RequestPermission
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.getcapacitor.BridgeActivity
import com.getcapacitor.CapConfig
import com.getcapacitor.BridgeWebChromeClient
import com.getcapacitor.BridgeWebViewClient
import dev.cardinal.stage.VoiceService.Companion.TAG
import org.json.JSONObject

/** 서버의 /stage 를 그대로 띄운다. 페이지가 음성을 쓴다고 알리면(web/src/stage-page/app.ts) 화면이 꺼져도 이어지게 한다. */
class MainActivity : BridgeActivity() {
    private val store by lazy { StageStore(this) }
    private val main = Handler(Looper.getMainLooper())
    private val askNotification = registerForActivityResult(RequestPermission()) { asking = false }
    private var asking = false // 알림 권한 창이 떠 있음. 다른 안내를 겹치지 않는다
    private val askBluetooth = registerForActivityResult(RequestPermission()) {}
    private val call by lazy { CallAudio(applicationContext) }
    private val release = Runnable {
        stage?.keepAwake = false
        VoiceService.stop(this)
    }
    private val stage get() = bridge?.webView as? StageWebView
    private var page: JavaScriptReplyProxy? = null // 지금 열린 스테이지 페이지에 말 걸기

    override fun onCreate(savedInstanceState: Bundle?) {
        val saved = store.server
        // 처음 한 번은 토큰(?token=)이 붙은 주소로 열고, 저장은 토큰 없이 한다. 토큰은 웹이 기억한다.
        // 알림을 눌러 열었으면 그 채널로 (최근 앱에서 다시 열 때는 옛 알림이므로 넘김)
        val fromHistory = intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
        val url = firstUrl ?: saved?.let { channelUrl(it, if (fromHistory) null else channelOf(intent)) }
        firstUrl = null
        config = CapConfig.Builder(this)
            .apply { if (url != null) setServerUrl(url) }
            .setBackgroundColor("#0e1626")
            .setPluginsConfiguration(JSONObject("""{"SystemBars":{"style":"DARK","insetsHandling":"disable"}}"""))
            .setLoggingEnabled(false)
            .setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
            .create()
        super.onCreate(savedInstanceState)
        keepClearOfBars()
        // 뒤로 가기로 화면을 없애면 대화도 끊기므로 홈으로만 나간다
        onBackPressedDispatcher.addCallback(this) {
            val web = bridge?.webView
            if (web?.canGoBack() == true) web.goBack() else moveTaskToBack(true)
        }
        if (url == null || intent.action == CHANGE_SERVER) askServer(saved)
        else if (intent.action == NOTIFY_SETTINGS && !fromHistory) notifySettings()
        else if (intent.action == SOUND_LOG && !fromHistory) soundLog()
        else if (store.notify && !NotifyService.allowed(this) && !store.askedNotification) {
            store.askedNotification = true
            asking = true
            askNotification.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    override fun onStart() {
        super.onStart()
        started++
        screen { copy(visible = true) }
    }

    override fun onStop() {
        super.onStop()
        // 주소를 바꾸면 새 화면이 먼저 뜨고 옛 화면이 나중에 멈춘다
        started--
        screen { copy(visible = started > 0) }
    }

    override fun onResume() {
        super.onResume()
        if (isFinishing) return
        NotifyService.startIfOn(this)
        if (store.server != null && store.notify && NotifyService.allowed(this) && !store.askedBattery) {
            store.askedBattery = true
            if (!batteryFree()) return askBattery()
        }
        askBluetoothOnce()
    }

    private fun screen(change: Screen.() -> Screen) {
        val s = NotifyService.screen.change()
        NotifyService.screen = s
        if (s.visible && s.onStage && s.channel != null) ReplyAlerts.clear(this, s.channel)
    }

    /**
     * 상태바·내비게이션 바·카메라 구멍·키보드 자리를 비운다. Capacitor 기본 처리는 WebView 140 부터 이 일을
     * 페이지에 맡기는데, 스테이지는 위쪽 여백을 두지 않아 메뉴가 상태바와 겹친다.
     */
    private fun keepClearOfBars() {
        val bars = WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
        val keyboard = WindowInsetsCompat.Type.ime()
        ViewCompat.setOnApplyWindowInsetsListener(window.decorView) { view, insets ->
            val used = insets.getInsets(bars or keyboard)
            view.setPadding(used.left, used.top, used.right, used.bottom)
            // 웹뷰가 같은 여백을 또 두지 않게 0 으로 넘긴다
            WindowInsetsCompat.Builder(insets).setInsets(bars, Insets.NONE).setInsets(keyboard, Insets.NONE).build()
        }
        ViewCompat.requestApplyInsets(window.decorView)
    }

    // 웹뷰가 페이지를 열기 전에 통로를 붙여야 첫 페이지부터 쓸 수 있다
    override fun load() {
        config.serverUrl?.let { listen(findViewById(R.id.webview), Uri.parse(it)) }
        super.load()
        bridge.webView.webChromeClient = object : BridgeWebChromeClient(bridge) {
            // 기본 구현은 매번 권한 창을 거쳐서, 화면이 꺼져 있으면 답변 뒤에 마이크가 다시 열리지 않는다
            override fun onPermissionRequest(request: PermissionRequest) {
                val server = config.serverUrl?.let { origin(Uri.parse(it)) }
                val micOnly = request.resources.contentEquals(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
                if (micOnly && canRecord() && origin(request.origin) == server) request.grant(request.resources)
                else super.onPermissionRequest(request)
            }
        }
        bridge.webView.setDownloadListener { url, _, disposition, mime, _ ->
            val file = Uri.parse(url)
            if (origin(file) == config.serverUrl?.let { origin(Uri.parse(it)) }) Downloads.start(this, file, disposition, mime)
        }
        bridge.webViewClient = object : BridgeWebViewClient(bridge) {
            override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                super.onPageStarted(view, url, favicon)
                page = null
                call.reset() // 옛 페이지의 마이크는 닫혔다
                screen { copy(onStage = url != null && Uri.parse(url).path == "/stage", channel = null) }
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                super.onReceivedError(view, request, error)
                if (request.isForMainFrame) askServer(store.server, "서버에 연결하지 못했습니다. Tailscale 이 켜져 있는지 확인하세요.")
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        val server = store.server
        if (bridge == null || server == null) return
        when (intent.action) {
            CHANGE_SERVER -> askServer(server)
            NOTIFY_SETTINGS -> notifySettings()
            SOUND_LOG -> soundLog()
            OPEN_CHANNEL -> channelOf(intent)?.let { c -> page?.postMessage(c) ?: bridge.webView.loadUrl(channelUrl(server, c)) }
        }
    }

    override fun onDestroy() {
        main.removeCallbacks(release)
        call.destroy()
        VoiceService.stop(this)
        super.onDestroy()
    }

    /** 페이지 → 앱: 'active' 음성을 쓰는 중, 'idle' 다 씀. 등록한 서버의 맨 위 페이지 말만 받는다. */
    private fun listen(web: WebView, server: Uri) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            Log.e(TAG, "WebView 가 오래돼 화면이 꺼지면 음성이 멈출 수 있음")
            return
        }
        WebViewCompat.addWebMessageListener(web, "CardinalApp", setOf(origin(server))) { _, message, _, isMainFrame, _ ->
            if (isMainFrame) voice(message.data == "active")
        }
        // 페이지 → 앱: 지금 보는 채널. 앱 → 페이지: 열 채널. CardinalApp 에 섞으면 첫 버전 앱이 '다 씀'으로 읽는다
        WebViewCompat.addWebMessageListener(web, "CardinalChannel", setOf(origin(server))) { _, message, _, isMainFrame, reply ->
            val channel = message.data
            if (!isMainFrame || channel !in STAGE_CHANNELS) return@addWebMessageListener
            page = reply
            screen { copy(onStage = true, channel = channel) }
        }
        // 페이지 → 앱: 'open' 마이크를 열려 함, 'close' 다 닫음. 앱 → 페이지: 'ready' 이제 열어도 됨 (web/src/asr/route.ts)
        WebViewCompat.addWebMessageListener(web, "CardinalAudio", setOf(origin(server))) { _, message, _, isMainFrame, reply ->
            if (!isMainFrame) return@addWebMessageListener
            if (message.data != "open") call.close()
            else if (canRecord()) call.open { reply.postMessage("ready") }
            else reply.postMessage("ready") // 마이크 권한부터. 허용하면 웹뷰가 블루투스를 고른다
        }
    }

    private fun canRecord() = checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

    private fun origin(uri: Uri) = "${uri.scheme}://${uri.encodedAuthority}"

    private fun voice(active: Boolean) {
        main.removeCallbacks(release)
        if (!active) {
            // 누르는 동안: 말하고 바로 화면을 꺼도 답까지 듣게 잠시 더 둔다. 화면이 꺼진 뒤에는 다시 켤 수 없다.
            main.postDelayed(release, LINGER_MS)
            return
        }
        // 뒤에서 다시 시작하면 마이크 권한이 막히므로 켜져 있으면 그대로 둔다
        if (VoiceService.running) return
        if (!canRecord()) return
        try {
            VoiceService.start(this)
            stage?.keepAwake = true
        } catch (e: IllegalStateException) {
            Log.e(TAG, "뒤에 있을 때는 서비스를 켤 수 없음", e)
        }
    }

    /** 없어도 폰 마이크로는 된다. 시스템 창은 까닭을 말해 주지 않으므로 먼저 알린다 */
    private fun askBluetoothOnce() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S || asking || store.server == null || store.askedBluetooth) return
        if (!packageManager.hasSystemFeature(PackageManager.FEATURE_BLUETOOTH)) return
        store.askedBluetooth = true
        if (checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED) return
        AlertDialog.Builder(this)
            .setTitle("차·이어폰 블루투스")
            .setMessage("차나 이어폰의 마이크로 듣고 말하려면 다음 창에서 근처 기기를 허용하세요. 허용하지 않으면 폰 마이크로 들을 수 있습니다.")
            .setPositiveButton("계속") { _, _ -> askBluetooth.launch(Manifest.permission.BLUETOOTH_CONNECT) }
            .setNegativeButton("나중에", null)
            .show()
    }

    /** adb 없이 차에서 바로 기록을 꺼낼 수 있게 */
    private fun soundLog() {
        val text = "앱 ${BuildConfig.VERSION_NAME}, Android ${Build.VERSION.RELEASE} (${Build.VERSION.SDK_INT}), WebView ${WebViewCompat.getCurrentWebViewPackage(this)?.versionName}\n" +
            "지금: ${call.state()}\n\n${SoundLog.text()}"
        AlertDialog.Builder(this)
            .setTitle("소리 진단")
            .setMessage(text)
            .setPositiveButton("공유") { _, _ ->
                startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text), null))
            }
            .setNegativeButton("닫기", null)
            .show()
    }

    // ---- 답변 알림 ----

    /** 상태 알림을 밀어 없앴어도 여기서 켜고 끌 수 있다 (앱 아이콘 길게 누르기) */
    private fun notifySettings() {
        val on = store.notify && NotifyService.allowed(this)
        val items = buildList<Pair<String, () -> Unit>> {
            if (on) add("알림 끄기" to { NotifyService.turnOff(this@MainActivity) })
            else add("알림 켜기" to ::turnOnNotify)
            if (!batteryFree()) add("배터리 제한 풀기" to ::askBattery)
            add("소리·팝업 설정" to ::openNotifySettings)
        }
        AlertDialog.Builder(this)
            .setTitle(if (on) "답변 알림 켜짐" else "답변 알림 꺼짐")
            .setItems(items.map { it.first }.toTypedArray()) { _, i -> items[i].second() }
            .show()
    }

    private fun turnOnNotify() {
        store.notify = true
        when {
            NotifyService.allowed(this) -> NotifyService.startIfOn(this)
            // 두 번 거절하면 시스템이 더 묻지 않으므로 설정으로 보낸다
            !store.askedNotification || shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS) -> {
                store.askedNotification = true
                askNotification.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
            else -> openNotifySettings()
        }
    }

    private fun openNotifySettings() =
        startActivity(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, packageName))

    private fun batteryFree() = getSystemService(PowerManager::class.java).isIgnoringBatteryOptimizations(packageName)

    @SuppressLint("BatteryLife") // 구글 푸시 없이 서버에 직접 붙는 앱이라 필요하다. 스토어에 올리지 않는다
    private fun askBattery() {
        AlertDialog.Builder(this)
            .setTitle("배터리 제한 풀기")
            .setMessage("폰이 오래 쉬면 안드로이드가 앱의 연결을 끊어 답변 알림이 늦게 옵니다. 바로 받으려면 다음 창에서 허용하세요. 배터리는 조금 더 씁니다.")
            .setPositiveButton("계속") { _, _ ->
                try {
                    startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:$packageName")))
                } catch (_: ActivityNotFoundException) {
                    startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                }
            }
            .setNegativeButton("나중에", null)
            .show()
    }

    private fun askServer(current: String?, message: String = "스테이지 주소를 넣으세요. 토큰이 있으면 뒤에 ?token=… 을 붙입니다.") {
        if (isFinishing) return
        val input = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            hint = "https://my-pc.example.ts.net"
            setText(current?.removeSuffix("/stage"))
            setSelection(text.length) // 토큰을 바로 이어 쓰게
        }
        AlertDialog.Builder(this)
            .setTitle("서버 주소")
            .setMessage(message)
            .setView(input)
            .setCancelable(current != null)
            .setPositiveButton("연결") { _, _ ->
                val url = stageUrl(input.text.toString())
                if (url == null) {
                    askServer(current, "https:// 로 시작하는 주소가 필요합니다. 마이크는 보안 연결에서만 열립니다.")
                } else {
                    store.setServer(url)
                    finish()
                    firstUrl = url.toString()
                    startActivity(Intent(this, MainActivity::class.java))
                }
            }
            .show()
    }

    companion object {
        const val OPEN_CHANNEL = "dev.cardinal.stage.OPEN_CHANNEL"
        const val EXTRA_CHANNEL = "channel"
        private const val NOTIFY_SETTINGS = "dev.cardinal.stage.NOTIFY_SETTINGS"
        private const val SOUND_LOG = "dev.cardinal.stage.SOUND_LOG"
        private const val CHANGE_SERVER = "dev.cardinal.stage.CHANGE_SERVER"

        // 인텐트로 넘기면 다른 앱이 아무 주소나 열게 할 수 있어 앱 안에서만 넘긴다
        private var firstUrl: String? = null
        private var started = 0
        private const val LINGER_MS = 3 * 60_000L

        private fun channelOf(intent: Intent) =
            intent.takeIf { it.action == OPEN_CHANNEL }?.getStringExtra(EXTRA_CHANNEL)?.takeIf { it in STAGE_CHANNELS }

        private fun channelUrl(server: String, channel: String?) = if (channel == null) server else "$server?channel=$channel"

        fun stageUrl(text: String): Uri? {
            val typed = text.trim()
            val uri = Uri.parse(if ("://" in typed) typed else "https://$typed")
            val local = BuildConfig.DEBUG && uri.scheme == "http" && uri.host == "localhost"
            if (uri.host.isNullOrEmpty() || (uri.scheme != "https" && !local)) return null
            return uri.buildUpon().path("/stage").fragment(null).build()
        }
    }
}
