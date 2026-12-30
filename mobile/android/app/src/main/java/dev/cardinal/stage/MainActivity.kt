package dev.cardinal.stage

import android.Manifest
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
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
    private val prefs by lazy { getSharedPreferences("stage", MODE_PRIVATE) }
    private val main = Handler(Looper.getMainLooper())
    private val askNotification = registerForActivityResult(RequestPermission()) {}
    private val release = Runnable {
        stage?.keepAwake = false
        VoiceService.stop(this)
    }
    private val stage get() = bridge?.webView as? StageWebView

    override fun onCreate(savedInstanceState: Bundle?) {
        val saved = prefs.getString(SERVER, null)
        // 처음 한 번은 토큰(?token=)이 붙은 주소로 열고, 저장은 토큰 없이 한다. 토큰은 웹이 기억한다.
        val url = firstUrl ?: saved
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
        bridge.webViewClient = object : BridgeWebViewClient(bridge) {
            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
                super.onReceivedError(view, request, error)
                if (request.isForMainFrame) askServer(prefs.getString(SERVER, null), "서버에 연결하지 못했습니다. Tailscale 이 켜져 있는지 확인하세요.")
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.action == CHANGE_SERVER && bridge != null) askServer(prefs.getString(SERVER, null))
    }

    override fun onDestroy() {
        main.removeCallbacks(release)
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
        if (Build.VERSION.SDK_INT >= 33 && !prefs.getBoolean(ASKED, false)) {
            prefs.edit().putBoolean(ASKED, true).apply()
            askNotification.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    private fun askServer(current: String?, message: String = "스테이지 주소를 넣으세요. 토큰이 있으면 뒤에 ?token=… 을 붙입니다.") {
        if (isFinishing) return
        val input = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            hint = "https://my-pc.example.ts.net"
            setText(current?.removeSuffix("/stage"))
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
                    prefs.edit().putString(SERVER, url.buildUpon().clearQuery().build().toString()).apply()
                    finish()
                    firstUrl = url.toString()
                    startActivity(Intent(this, MainActivity::class.java))
                }
            }
            .show()
    }

    companion object {
        private const val SERVER = "server"
        private const val ASKED = "asked_notification"
        private const val CHANGE_SERVER = "dev.cardinal.stage.CHANGE_SERVER"

        // 인텐트로 넘기면 다른 앱이 아무 주소나 열게 할 수 있어 앱 안에서만 넘긴다
        private var firstUrl: String? = null
        private const val LINGER_MS = 3 * 60_000L

        fun stageUrl(text: String): Uri? {
            val typed = text.trim()
            val uri = Uri.parse(if ("://" in typed) typed else "https://$typed")
            val local = BuildConfig.DEBUG && uri.scheme == "http" && uri.host == "localhost"
            if (uri.host.isNullOrEmpty() || (uri.scheme != "https" && !local)) return null
            return uri.buildUpon().path("/stage").fragment(null).build()
        }
    }
}
