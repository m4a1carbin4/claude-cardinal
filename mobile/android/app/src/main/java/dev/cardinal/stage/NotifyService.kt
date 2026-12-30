package dev.cardinal.stage

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import dev.cardinal.stage.VoiceService.Companion.TAG
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.util.concurrent.TimeUnit

/**
 * 앱 화면이 없어도 서버의 /ws/stage 에 붙어 답변을 알림으로 띄우는 포그라운드 서비스.
 * 마이크 서비스(VoiceService)와 따로 둔다: 마이크 종류는 앱이 보일 때만 켤 수 있지만 이쪽은 늘 떠 있고 부팅 뒤에도 켜져야 한다.
 */
class NotifyService : Service() {
    private enum class State(val label: String) {
        CONNECTING("서버에 연결하는 중"),
        CONNECTED("답변을 기다리는 중"),
        WAITING("연결 끊김 · 다시 연결하는 중"),
        REFUSED("서버가 연결을 거절함 · 주소와 토큰을 확인하세요"),
    }

    private val main = Handler(Looper.getMainLooper())
    private val store by lazy { StageStore(this) }
    private val http by lazy { OkHttpClient.Builder().pingInterval(1, TimeUnit.MINUTES).build() }
    private val wakeLock by lazy {
        getSystemService(PowerManager::class.java)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "CardinalStage:notify").apply { setReferenceCounted(false) }
    }
    private var socket: WebSocket? = null
    private var target: Pair<String, String?>? = null
    private var state = State.CONNECTING
    private var attempt = 0
    private var network: Network? = null
    private val retry = Runnable { connect() }
    private val noAnswer = Runnable {
        Log.i(TAG, "알림: 응답이 없어 다시 붙음")
        drop()
        connect()
    }

    private val networks = object : ConnectivityManager.NetworkCallback() {
        // Wi-Fi ↔ LTE, Tailscale 켜고 끄기. 옛 연결은 조용히 죽어 있을 수 있다
        override fun onAvailable(n: Network) {
            main.post {
                val changed = network != null && network != n
                network = n
                if (changed || state == State.WAITING) check()
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(networks)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ON) store.notify = true
        try {
            val type = if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0
            ServiceCompat.startForeground(this, STATUS_ID, status(), type)
        } catch (e: Exception) {
            // 시스템이 뒤에서 다시 살렸는데 배터리 제한이 걸려 있으면 막힌다. 앱을 열면 다시 켜진다
            Log.e(TAG, "알림 서비스를 못 켬", e)
            stopSelf()
            return START_NOT_STICKY
        }
        if (!canRun(this, store)) {
            stop(this)
            return START_NOT_STICKY
        }
        getSystemService(NotificationManager::class.java).cancel(OFF_ID)
        scheduleCheck()
        val now = store.server!! to store.token
        when {
            now != target -> {
                target = now
                drop()
                attempt = 0
                connect()
            }
            intent?.action == CHECK -> check()
            socket == null && state != State.REFUSED -> connect()
        }
        return START_STICKY
    }

    // 최근 앱에서 밀어도(onTaskRemoved) 그대로 둔다. 시스템이 프로세스를 죽이면 START_STICKY 와 15분 확인이 다시 살린다

    override fun onDestroy() {
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(networks)
        main.removeCallbacksAndMessages(null)
        drop()
        if (wakeLock.isHeld) wakeLock.release()
        Log.i(TAG, "알림 서비스 꺼짐")
    }

    // ---- 연결 ----

    private fun connect() {
        main.removeCallbacks(retry)
        val (server, token) = target ?: return
        if (socket != null) return
        awake(30_000)
        if (state != State.WAITING) show(State.CONNECTING)
        val url = Uri.parse(server).buildUpon().path("/ws/stage").build().toString()
        val request = Request.Builder().url(url).apply { if (token != null) header("Authorization", "Bearer $token") }.build()
        socket = http.newWebSocket(request, Listener())
    }

    private fun drop() {
        main.removeCallbacks(noAnswer)
        socket?.cancel()
        socket = null
    }

    private fun lost(refused: Boolean) {
        main.removeCallbacks(noAnswer)
        socket = null
        if (refused) {
            // 토큰이 틀렸으면 자주 두드려도 소용없다. 15분 확인이나 주소를 바꿀 때만 다시 해 본다
            show(State.REFUSED)
            return
        }
        show(State.WAITING)
        val wait = backoffMs(attempt++)
        Log.i(TAG, "알림: 연결 끊김, ${wait}ms 뒤 다시")
        // 잠든 폰에서는 타이머가 멈추므로 짧은 재시도 동안만 깨워 둔다. 더 길어지면 15분 확인이 맡는다
        if (wait < 40_000) awake(wait + 5_000)
        main.postDelayed(retry, wait)
    }

    /** 살아 있는지 물어본다. 서버는 모르는 요청에도 result 로 답한다. */
    private fun check() {
        val s = socket
        if (s == null || state != State.CONNECTED) {
            drop()
            attempt = 0
            connect()
            return
        }
        awake(20_000)
        main.removeCallbacks(noAnswer)
        main.postDelayed(noAnswer, 15_000)
        s.send("""{"type":"ping","id":"app-check"}""")
    }

    private inner class Listener : WebSocketListener() {
        private fun ifCurrent(ws: WebSocket, run: () -> Unit) = main.post { if (ws === socket) run() }

        override fun onOpen(webSocket: WebSocket, response: Response) {
            ifCurrent(webSocket) {
                attempt = 0
                show(State.CONNECTED)
                Log.i(TAG, "알림: 연결됨")
            }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            awake(10_000)
            val feed = parseFeed(text)
            ifCurrent(webSocket) {
                main.removeCallbacks(noAnswer)
                receive(feed)
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            ifCurrent(webSocket) { lost(refused = code == 4401) }
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            val code = response?.code
            ifCurrent(webSocket) { lost(refused = code == 401 || code == 403) }
        }
    }

    private fun receive(feed: Feed) {
        val received = store.received
        val fresh = when (feed) {
            is Feed.Hello -> received.hello(feed.history)
            is Feed.Live -> if (received.live(feed.message)) listOf(feed.message) else emptyList()
            Feed.Other -> return
        }
        store.received = received
        for ((channel, messages) in fresh.groupBy { it.channel }) {
            val alert = alertFor(channel, screen, VoiceService.running)
            Log.i(TAG, "알림: $channel ${messages.size}개 $alert")
            if (alert != Alert.NONE) ReplyAlerts.show(this, channel, messages, silent = alert == Alert.SILENT)
        }
    }

    private fun awake(ms: Long) = wakeLock.acquire(ms)

    /** 잠든 폰에서도 도는 15분 확인. 정확한 시각은 아니다 (정확한 알람 권한은 쓰지 않음). */
    private fun scheduleCheck() = getSystemService(AlarmManager::class.java)
        .setAndAllowWhileIdle(AlarmManager.ELAPSED_REALTIME_WAKEUP, SystemClock.elapsedRealtime() + CHECK_MS, checkIntent(this))

    // ---- 상태 알림 ----

    private fun show(s: State) {
        if (s == state) return
        state = s
        getSystemService(NotificationManager::class.java).notify(STATUS_ID, status())
    }

    private fun status(): Notification = statusBuilder(this)
        .setContentTitle("답변 알림 켜짐")
        .setContentText(state.label)
        .setOngoing(true)
        .addAction(0, "끄기", PendingIntent.getBroadcast(this, 0, Intent(this, NotifyReceiver::class.java).setAction(OFF), PendingIntent.FLAG_IMMUTABLE))
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        .build()

    companion object {
        const val OFF = "dev.cardinal.stage.NOTIFY_OFF"
        private const val ON = "dev.cardinal.stage.NOTIFY_ON"
        private const val CHECK = "dev.cardinal.stage.NOTIFY_CHECK"
        private const val CHANNEL = "notify-status"
        private const val STATUS_ID = 2
        private const val OFF_ID = 3
        private const val CHECK_MS = 15 * 60_000L

        /** MainActivity 가 채운다. 알림을 띄울지 정할 때 쓴다 */
        var screen = Screen()

        fun allowed(context: Context) =
            Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

        private fun canRun(context: Context, store: StageStore) = store.notify && store.server != null && allowed(context)

        /** 켜 두기로 했으면 켠다. 뒤에서 막히면(Android 12+) 다음에 앱을 열 때 켜진다. */
        fun startIfOn(context: Context) {
            if (!canRun(context, StageStore(context))) return
            try {
                context.startForegroundService(Intent(context, NotifyService::class.java))
            } catch (e: IllegalStateException) {
                Log.e(TAG, "뒤에 있어 알림 서비스를 못 켬", e)
            }
        }

        private fun stop(context: Context) {
            context.getSystemService(AlarmManager::class.java).cancel(checkIntent(context))
            context.stopService(Intent(context, NotifyService::class.java))
        }

        /** 사용자가 끔. 알림창에서 다시 켤 수 있게 밀어 없앨 수 있는 알림을 남긴다. */
        fun turnOff(context: Context) {
            StageStore(context).apply {
                notify = false
                forgetReceived()
            }
            stop(context)
            if (!allowed(context)) return
            val on = PendingIntent.getForegroundService(
                context, 1, Intent(context, NotifyService::class.java).setAction(ON), PendingIntent.FLAG_IMMUTABLE,
            )
            context.getSystemService(NotificationManager::class.java).notify(
                OFF_ID,
                statusBuilder(context).setContentTitle("답변 알림 꺼짐").addAction(0, "켜기", on).build(),
            )
        }

        private fun statusBuilder(context: Context): NotificationCompat.Builder {
            context.getSystemService(NotificationManager::class.java)
                .createNotificationChannel(NotificationChannel(CHANNEL, "답변 알림 연결 상태", NotificationManager.IMPORTANCE_LOW))
            val open = PendingIntent.getActivity(
                context, 100, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK), PendingIntent.FLAG_IMMUTABLE,
            )
            return NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentIntent(open)
                .setSilent(true)
        }

        private fun checkIntent(context: Context) = PendingIntent.getForegroundService(
            context, 0, Intent(context, NotifyService::class.java).setAction(CHECK), PendingIntent.FLAG_IMMUTABLE,
        )
    }
}

/** 알림의 '끄기', 그리고 폰이나 앱이 새로 시작됐을 때 다시 켜기 */
class NotifyReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) = when (intent.action) {
        NotifyService.OFF -> NotifyService.turnOff(context)
        Intent.ACTION_BOOT_COMPLETED, Intent.ACTION_MY_PACKAGE_REPLACED -> NotifyService.startIfOn(context)
        else -> Unit
    }
}
