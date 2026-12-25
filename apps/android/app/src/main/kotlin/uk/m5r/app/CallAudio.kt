package uk.m5r.app

import android.app.Activity
import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.PowerManager

/** Earpiece, headset or loudspeaker, and a dark screen while the phone is at your ear. */
class CallAudio(private val activity: Activity, private val onSpeaker: (Boolean) -> Unit) {
    private val audio = activity.getSystemService(AudioManager::class.java)
    private val proximity = activity.getSystemService(PowerManager::class.java).run {
        if (isWakeLockLevelSupported(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK)) newWakeLock(PowerManager.PROXIMITY_SCREEN_OFF_WAKE_LOCK, "m5r:ear") else null
    }
    private var active = false
    private var speaker = false
    /** The WebView has its own opinion about where sound goes when it opens the microphone. Ours wins, a few times at most. */
    private var corrections = 0
    private val watcher = if (Build.VERSION.SDK_INT >= 31) AudioManager.OnCommunicationDeviceChangedListener { device ->
        if (active && corrections < 5 && device?.id != target()?.id) {
            corrections++
            route()
        }
    } else null

    fun update(call: Call?) {
        val busy = call?.busy == true
        if (busy && !active) {
            active = true
            corrections = 0
            audio.mode = AudioManager.MODE_IN_COMMUNICATION
            activity.volumeControlStream = AudioManager.STREAM_VOICE_CALL
            if (Build.VERSION.SDK_INT >= 31) audio.addOnCommunicationDeviceChangedListener(activity.mainExecutor, watcher!!)
            use(call.video && headset() == null)
        } else if (!busy && active) {
            active = false
            if (Build.VERSION.SDK_INT >= 31) {
                audio.removeOnCommunicationDeviceChangedListener(watcher!!)
                audio.clearCommunicationDevice()
            } else {
                @Suppress("DEPRECATION")
                audio.isSpeakerphoneOn = false
            }
            audio.mode = AudioManager.MODE_NORMAL
            activity.volumeControlStream = AudioManager.USE_DEFAULT_STREAM_TYPE
        }
        nearEar(busy && call?.video == false && !speaker)
    }

    fun use(speaker: Boolean) {
        if (!active) return
        this.speaker = speaker
        corrections = 0
        route()
        onSpeaker(speaker)
        nearEar(!speaker && LineService.call?.video == false)
    }

    private fun nearEar(on: Boolean) {
        val lock = proximity ?: return
        if (on && !lock.isHeld) lock.acquire(4 * 3600_000L)
        if (!on && lock.isHeld) lock.release(PowerManager.RELEASE_FLAG_WAIT_FOR_NO_PROXIMITY)
    }

    private fun route() {
        if (Build.VERSION.SDK_INT >= 31) {
            target()?.let { audio.setCommunicationDevice(it) }
        } else {
            @Suppress("DEPRECATION")
            audio.isSpeakerphoneOn = speaker
        }
    }

    private fun devices(): List<AudioDeviceInfo> =
        if (Build.VERSION.SDK_INT >= 31) audio.availableCommunicationDevices else audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).toList()

    private fun headset() = HEADSETS.firstNotNullOfOrNull { type -> devices().find { it.type == type } }

    private fun target(): AudioDeviceInfo? {
        val builtIn = { type: Int -> devices().find { it.type == type } }
        val loud = builtIn(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER)
        // Tablets have no earpiece.
        return if (speaker) loud else headset() ?: builtIn(AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) ?: loud
    }

    private companion object {
        /** Best first. The newer ones are just numbers to older phones. */
        val HEADSETS = listOf(
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_HEADSET,
            26 /* TYPE_BLE_HEADSET */, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, 23, /* TYPE_HEARING_AID */
        )
    }
}
