package dev.cardinal.stage

import android.annotation.SuppressLint
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationCompat.MessagingStyle
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.Person
import java.time.Instant

/** 답변 팝업. 스테이지 채널마다 알림 하나에 최근 말을 쌓는다. */
object ReplyAlerts {
    private const val CHANNEL = "replies"
    private const val TAG = "reply"

    @SuppressLint("MissingPermission") // 서비스는 알림 권한이 있을 때만 켜진다. 나중에 빼앗기면 시스템이 버린다
    fun show(context: Context, channel: String, messages: List<StageMessage>, silent: Boolean) {
        val lines = messages.mapNotNull { m -> preview(m.text, m.files)?.let { it to time(m.at) } }
        if (lines.isEmpty()) return
        val manager = context.getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL, "스테이지 답변", NotificationManager.IMPORTANCE_HIGH)
                .apply { description = "세션이 스테이지로 보낸 말을 팝업으로 알림" },
        )
        val id = STAGE_CHANNELS.keys.indexOf(channel)
        // 아직 떠 있는 알림이 있으면 거기에 이어 붙인다
        val style = manager.activeNotifications.firstOrNull { it.tag == TAG && it.id == id }
            ?.let { MessagingStyle.extractMessagingStyleFromNotification(it.notification) }
            ?: MessagingStyle(Person.Builder().setName("나").build())
        val sender = Person.Builder().setName("${STAGE_CHANNELS[channel]} · $channel").setKey(channel).build()
        for ((text, at) in lines) style.addMessage(text, at, sender)
        val open = PendingIntent.getActivity(
            context, id,
            Intent(context, MainActivity::class.java).setAction(MainActivity.OPEN_CHANNEL)
                .putExtra(MainActivity.EXTRA_CHANNEL, channel).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        NotificationManagerCompat.from(context).notify(
            TAG, id,
            NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setStyle(style)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(open)
                .setAutoCancel(true)
                .setSilent(silent)
                .build(),
        )
    }

    fun clear(context: Context, channel: String) =
        NotificationManagerCompat.from(context).cancel(TAG, STAGE_CHANNELS.keys.indexOf(channel))

    private fun time(at: String) = runCatching { Instant.parse(at).toEpochMilli() }.getOrDefault(System.currentTimeMillis())
}
