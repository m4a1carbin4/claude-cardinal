package dev.cardinal.stage

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat

/** 마이크를 쓰는 동안 앱을 살려 두는 포그라운드 서비스. 앱이 화면에 보일 때만 시작할 수 있다 (Android 14+). */
class VoiceService : Service() {
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        try {
            val type = if (Build.VERSION.SDK_INT >= 30) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
            } else {
                0
            }
            ServiceCompat.startForeground(this, ID, notification(this), type)
        } catch (e: Exception) {
            Log.e(TAG, "서비스를 못 켬", e)
            stopSelf()
            return START_NOT_STICKY
        }
        if (wakeLock == null) {
            wakeLock = getSystemService(PowerManager::class.java)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "CardinalStage:voice")
                .apply { acquire() }
        }
        running = true
        Log.i(TAG, "서비스 켜짐")
        return START_NOT_STICKY
    }

    // 최근 앱에서 밀어 끄면 듣기도 끝낸다
    override fun onTaskRemoved(rootIntent: Intent?) = stopSelf()

    override fun onDestroy() {
        wakeLock?.release()
        wakeLock = null
        running = false
        Log.i(TAG, "서비스 꺼짐")
    }

    companion object {
        const val TAG = "CardinalStage"
        private const val CHANNEL = "voice"
        private const val ID = 1

        var running = false
            private set
        private var bluetooth = false

        /** 차에서 붙었는지 폰만 보고 알 수 있게 알림에 적는다 */
        fun bluetooth(context: Context, on: Boolean) {
            bluetooth = on
            if (running) context.getSystemService(NotificationManager::class.java).notify(ID, notification(context))
        }

        fun start(context: Context) = context.startForegroundService(Intent(context, VoiceService::class.java))

        fun stop(context: Context) = context.stopService(Intent(context, VoiceService::class.java))

        private fun notification(context: Context): Notification {
            context.getSystemService(NotificationManager::class.java)
                .createNotificationChannel(NotificationChannel(CHANNEL, "음성 대화", NotificationManager.IMPORTANCE_LOW))
            val open = PendingIntent.getActivity(
                context, 0, Intent(context, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE,
            )
            return NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle("Cardinal Stage")
                .setContentText(if (bluetooth) "음성 대화 중 · 블루투스 통화로 듣는 중" else "음성 대화 중")
                .setContentIntent(open)
                .setOngoing(true)
                .setSilent(true)
                .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
                .build()
        }
    }
}
