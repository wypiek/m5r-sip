package uk.m5r.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import androidx.core.app.NotificationCompat
import androidx.core.app.Person
import androidx.core.net.toUri

/** Every notification the app shows. */
class Notes(private val context: Context) {
    private val manager = context.getSystemService(NotificationManager::class.java)
    private var ringing: String? = null

    init {
        val ringtone = AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE).build()
        // Android never lets an app change the sound of a channel, so a new ringtone takes a new one.
        manager.deleteNotificationChannel("calls")
        manager.createNotificationChannels(listOf(
            channel(CALLS, "Incoming calls", NotificationManager.IMPORTANCE_HIGH) {
                setSound("android.resource://${context.packageName}/raw/ringtone".toUri(), ringtone)
                vibrationPattern = longArrayOf(0, 800, 600, 800, 600)
                enableVibration(true)
            },
            channel(MESSAGES, "Messages", NotificationManager.IMPORTANCE_HIGH),
            channel(MISSED, "Missed calls", NotificationManager.IMPORTANCE_DEFAULT),
            channel(LINE, "Ready for calls", NotificationManager.IMPORTANCE_LOW) {
                description = "Android shows this while M5R waits for calls in the background. You can hide it without missing any."
                setShowBadge(false)
            },
        ))
    }

    private fun channel(id: String, name: String, importance: Int, more: NotificationChannel.() -> Unit = {}) =
        NotificationChannel(id, name, importance).apply(more)

    private fun open(key: String, extras: Intent.() -> Unit = {}): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).setAction(key).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK).apply(extras)
        return PendingIntent.getActivity(context, key.hashCode(), intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    private fun service(action: String, callId: String): PendingIntent {
        val intent = Intent(context, LineService::class.java).setAction(action).putExtra(LineService.CALL_ID, callId)
        return PendingIntent.getForegroundService(context, action.hashCode(), intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }

    private fun builder(channel: String) = NotificationCompat.Builder(context, channel)
        .setSmallIcon(R.drawable.notification)
        .setColor(context.getColor(R.color.green))

    private fun person(domain: String, name: String) = Person.Builder().setName(name.ifEmpty { domain }).setImportant(true).build()

    fun ring(callId: String, from: String, name: String, video: Boolean) {
        if (ringing == callId) return
        ringing = callId
        val answer = open("answer") { putExtra(MainActivity.ANSWER, callId).putExtra(MainActivity.CALL, true) }
        val look = open("ringing") { putExtra(MainActivity.CALL, true) }
        val note = builder(CALLS)
            .setContentTitle(name.ifEmpty { from })
            .setContentText(if (video) "Incoming video call" else "Incoming call")
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setStyle(NotificationCompat.CallStyle.forIncomingCall(person(from, name), service(LineService.DECLINE, callId), answer).setIsVideo(video))
            .setContentIntent(look)
            .setFullScreenIntent(look, true) // Lights up a locked phone.
            .setOngoing(true)
            .setTimeoutAfter(RING_LIMIT)
            .build()
        note.flags = note.flags or Notification.FLAG_INSISTENT // Repeat the ringtone.
        manager.notify(RING_ID, note)
    }

    /** null: whatever is ringing. */
    fun stopRinging(callId: String? = null) {
        if (ringing == null || (callId != null && callId != ringing)) return
        ringing = null
        manager.cancel(RING_ID)
    }

    fun missed(callId: String, from: String, name: String) {
        val note = builder(MISSED)
            .setContentTitle("Missed call")
            .setContentText(name.ifEmpty { from })
            .setCategory(NotificationCompat.CATEGORY_MISSED_CALL)
            .setContentIntent(open("missed") { putExtra(MainActivity.PATH, "/@$from") })
            .setAutoCancel(true)
            .build()
        manager.notify(callId, MISSED_ID, note)
    }

    fun message(chatId: String, title: String, body: String) {
        val note = builder(MESSAGES)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(NotificationCompat.BigTextStyle().bigText(body))
            .setCategory(NotificationCompat.CATEGORY_MESSAGE)
            .setContentIntent(open("chat $chatId") { putExtra(MainActivity.PATH, "/chats/$chatId") })
            .setAutoCancel(true)
            .build()
        manager.notify(chatId, MESSAGE_ID, note)
    }

    fun read(chatId: String) = manager.cancel(chatId, MESSAGE_ID)

    fun clear() = manager.cancelAll()

    fun waiting(online: Boolean): Notification = builder(LINE)
        .setContentTitle(if (online) "Ready for calls" else "Waiting for a connection")
        .setContentIntent(open("open"))
        .setOngoing(true)
        .setSilent(true)
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_DEFERRED)
        .build()

    fun talking(peer: String, name: String, video: Boolean): Notification = builder(LINE)
        .setContentTitle(name.ifEmpty { peer })
        .setContentText("In a call")
        .setCategory(NotificationCompat.CATEGORY_CALL)
        .setStyle(NotificationCompat.CallStyle.forOngoingCall(person(peer, name), service(LineService.HANG_UP, "")).setIsVideo(video))
        .setContentIntent(open("open"))
        .setOngoing(true)
        .setSilent(true)
        .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
        .build()

    companion object {
        const val LINE_ID = 1
        private const val RING_ID = 2
        private const val MISSED_ID = 3
        private const val MESSAGE_ID = 4
        private const val CALLS = "calls-2"
        private const val MESSAGES = "messages"
        private const val MISSED = "missed"
        private const val LINE = "line"
        /** In case we never hear that it stopped. The server gives up after 45 seconds. */
        private const val RING_LIMIT = 50_000L
    }
}
