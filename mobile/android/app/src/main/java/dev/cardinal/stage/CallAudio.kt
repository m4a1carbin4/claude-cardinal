package dev.cardinal.stage

import android.Manifest
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import androidx.annotation.RequiresApi
import androidx.core.content.ContextCompat

/**
 * 마이크를 여닫는 데 맞춰 차·이어폰을 통화로 붙이고 뗀다 (규칙은 CallRoute).
 * 웹뷰도 마이크를 열 때 블루투스를 고르지만, 붙기를 기다리거나 다시 해 보지 않고,
 * 블루투스 권한이 없으면 듣는 도중에 붙은 차로 갈아타지 않는다.
 */
@Suppress("DEPRECATION") // Android 11 까지의 SCO
class CallAudio(private val context: Context) : CallPhone {
    private val audio = context.getSystemService(AudioManager::class.java)
    private val main = Handler(Looper.getMainLooper())
    private val route = CallRoute(this)
    private val watch: Watch = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) WatchS() else WatchOld()
    private var wasBusy = busy

    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<AudioDeviceInfo>) = changed("붙음", added)
        override fun onAudioDevicesRemoved(removed: Array<AudioDeviceInfo>) = changed("떨어짐", removed)
        private fun changed(what: String, list: Array<AudioDeviceInfo>) {
            SoundLog.add("기기 $what: ${list.names()}")
            route.onDevices()
        }
    }

    init {
        audio.registerAudioDeviceCallback(devices, main)
        watch.start()
    }

    fun open(ready: () -> Unit) {
        SoundLog.add("마이크 열기 전: ${state()}")
        route.open {
            SoundLog.add("마이크 열어도 됨: ${state()}")
            ready()
        }
    }

    fun close() {
        SoundLog.add("마이크 닫음")
        route.close()
    }

    /** 진단에 쓰는 지금 상태 */
    fun state(): String {
        val permission = when {
            Build.VERSION.SDK_INT < Build.VERSION_CODES.S -> "필요 없음"
            context.checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED -> "허용"
            else -> "없음"
        }
        val call = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            "통화 기기=${audio.communicationDevice?.type?.let(::name)}, 고를 수 있음=${audio.availableCommunicationDevices.toTypedArray().names()}"
        } else {
            "SCO=${audio.isBluetoothScoOn}, 출력=${audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).names()}"
        }
        return "모드=${mode(audio.mode)}, $call, 근처 기기 권한=$permission"
    }

    fun reset() = route.reset()

    fun destroy() {
        route.reset()
        audio.unregisterAudioDeviceCallback(devices)
        watch.stop()
        main.removeCallbacksAndMessages(null)
    }

    override val busy
        get() = when (audio.mode) {
            AudioManager.MODE_NORMAL, AudioManager.MODE_IN_COMMUNICATION -> false
            else -> true // 벨, 통화, 통화 걸러 받기
        }

    override val headset: Boolean
        get() {
            val types = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                audio.availableCommunicationDevices.map { it.type }
            } else {
                if (!audio.isBluetoothScoAvailableOffCall) return false
                audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type }
            }
            return types.any { it in BLUETOOTH } && types.none { it in WIRED }
        }

    override fun connect() {
        SoundLog.add("블루투스 통화 연결 요청")
        // 요청한 뒤에 물으면 처리될 때까지 화면이 멈춘다
        val already = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && audio.communicationDevice?.type in BLUETOOTH
        // 모드가 먼저: 통화 모드를 쥔 앱의 기기 선택이 우선한다
        audio.mode = AudioManager.MODE_IN_COMMUNICATION
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            val device = audio.availableCommunicationDevices.firstOrNull { it.type in BLUETOOTH }
            if (device == null || !audio.setCommunicationDevice(device)) SoundLog.add("블루투스 통화 연결을 거절당함")
            else if (already) route.onConnected(true) // 이미 붙어 있으면 바뀜 알림이 없다
        } else if (audio.isBluetoothScoOn) {
            route.onConnected(true)
        } else {
            audio.startBluetoothSco()
        }
    }

    override fun disconnect() {
        SoundLog.add("블루투스 통화 놓음")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) audio.clearCommunicationDevice() else audio.stopBluetoothSco()
        audio.mode = AudioManager.MODE_NORMAL
    }

    override fun later(ms: Long, task: () -> Unit): () -> Unit {
        val run = Runnable(task)
        main.postDelayed(run, ms)
        return { main.removeCallbacks(run) }
    }

    override fun changed(connected: Boolean) {
        SoundLog.add(if (connected) "블루투스 통화 연결됨" else "블루투스 통화 끊김")
        VoiceService.bluetooth(context, connected)
    }

    private interface Watch {
        fun start()
        fun stop()
    }

    @RequiresApi(Build.VERSION_CODES.S)
    private inner class WatchS : Watch {
        // SCO 가 실제로 붙어야 통화 기기가 블루투스로 바뀐다
        private val device = AudioManager.OnCommunicationDeviceChangedListener {
            SoundLog.add("통화 기기 바뀜: ${it?.type?.let(::name)}")
            route.onConnected(it?.type in BLUETOOTH)
        }
        private val mode = AudioManager.OnModeChangedListener {
            SoundLog.add("모드 바뀜: ${mode(it)}")
            if (busy == wasBusy) return@OnModeChangedListener
            wasBusy = busy
            route.onBusy()
        }

        override fun start() {
            audio.addOnCommunicationDeviceChangedListener(context.mainExecutor, device)
            audio.addOnModeChangedListener(context.mainExecutor, mode)
        }

        override fun stop() {
            audio.removeOnCommunicationDeviceChangedListener(device)
            audio.removeOnModeChangedListener(mode)
        }
    }

    private inner class WatchOld : Watch {
        private val sco = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                if (isInitialStickyBroadcast) return
                val state = intent.getIntExtra(AudioManager.EXTRA_SCO_AUDIO_STATE, AudioManager.SCO_AUDIO_STATE_ERROR)
                SoundLog.add("SCO 상태: $state (0 끊김, 1 연결됨, 2 연결 중)")
                when (state) {
                    AudioManager.SCO_AUDIO_STATE_CONNECTED -> route.onConnected(true)
                    AudioManager.SCO_AUDIO_STATE_DISCONNECTED -> route.onConnected(false)
                }
            }
        }

        override fun start() {
            val filter = IntentFilter(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED)
            ContextCompat.registerReceiver(context, sco, filter, ContextCompat.RECEIVER_NOT_EXPORTED)
        }

        override fun stop() = context.unregisterReceiver(sco)
    }

    private companion object {
        fun mode(mode: Int) = when (mode) {
            AudioManager.MODE_NORMAL -> "보통"
            AudioManager.MODE_RINGTONE -> "벨"
            AudioManager.MODE_IN_CALL -> "전화"
            AudioManager.MODE_IN_COMMUNICATION -> "통화(앱)"
            else -> "$mode"
        }

        fun name(type: Int) = when (type) {
            AudioDeviceInfo.TYPE_BUILTIN_EARPIECE -> "귀 스피커"
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER -> "폰 스피커"
            AudioDeviceInfo.TYPE_BUILTIN_MIC -> "폰 마이크"
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO -> "블루투스 통화"
            AudioDeviceInfo.TYPE_BLUETOOTH_A2DP -> "블루투스 미디어"
            AudioDeviceInfo.TYPE_BLE_HEADSET -> "LE 오디오"
            in WIRED -> "유선"
            else -> "종류 $type"
        }

        fun Array<AudioDeviceInfo>.names() = map { name(it.type) }.distinct().toString()

        val BLUETOOTH = setOf(AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_BLE_HEADSET)

        // 웹뷰도 유선을 먼저 고른다. 다르게 고르면 서로 뒤집는다
        val WIRED = setOf(
            AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_USB_HEADSET, AudioDeviceInfo.TYPE_USB_DEVICE,
        )
    }
}
