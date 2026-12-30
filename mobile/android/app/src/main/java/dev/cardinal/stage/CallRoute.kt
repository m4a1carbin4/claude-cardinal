package dev.cardinal.stage

/** 폰의 소리 길. 실제 구현은 CallAudio.kt */
interface CallPhone {
    /** 전화가 울리거나 통화 중 */
    val busy: Boolean

    /** 마이크로 쓸 블루투스가 붙어 있음 (유선이 꽂혀 있으면 그쪽이 먼저라 false) */
    val headset: Boolean

    fun connect()
    fun disconnect()

    /** 되돌려 준 함수를 부르면 취소 */
    fun later(ms: Long, task: () -> Unit): () -> Unit
    fun changed(connected: Boolean)
}

/**
 * 마이크를 쓰는 동안 블루투스를 통화(HFP/SCO)로 붙여 두는 규칙. 안드로이드에 기대지 않는다.
 * 전화가 오면 비켜 주고, 차에서 끊으면 몇 번만 다시 해 본다. 블루투스가 없으면 아무것도 바꾸지 않는다.
 */
class CallRoute(private val phone: CallPhone) {
    private var wanted = false
    private var held = false // 통화 길을 요청해 둠
    private var connected = false
    private var tries = 0
    private var ready: (() -> Unit)? = null
    private var timer: (() -> Unit)? = null

    /** 마이크를 열기 전. 붙었거나, 붙일 것이 없거나, 기다릴 만큼 기다렸으면 [ready] */
    fun open(ready: () -> Unit) {
        stopTimer()
        wanted = true
        tries = 0
        this.ready = ready
        if (connected) answer() else acquire()
    }

    /** 마이크를 닫은 뒤. 웹뷰가 제 몫을 먼저 정리하게 조금 있다가 놓는다 */
    fun close() {
        wanted = false
        ready = null
        stopTimer()
        if (held) timer = phone.later(RELEASE_MS, ::release)
    }

    /** 앱이나 페이지가 사라짐 */
    fun reset() {
        close()
        stopTimer()
        release()
    }

    fun onConnected(on: Boolean) {
        if (!held || on == connected) return
        connected = on
        phone.changed(on)
        if (on) {
            stopTimer()
            answer()
        } else if (wanted && !phone.busy) {
            retry()
        }
    }

    /** 블루투스가 붙거나 떨어짐 */
    fun onDevices() {
        if (!wanted || phone.busy) return
        if (phone.headset) {
            if (held) return
            tries = 0
            acquire()
        } else if (held) {
            stopTimer()
            release()
            answer()
        }
    }

    /** 전화가 시작되거나 끝남 */
    fun onBusy() {
        if (phone.busy) {
            stopTimer()
            release()
            answer()
        } else if (wanted && !held) {
            stopTimer()
            tries = 0
            timer = phone.later(AFTER_CALL_MS, ::acquire)
        }
    }

    private fun acquire() {
        timer = null
        if (!wanted || phone.busy || !phone.headset) return answer()
        held = true
        tries++
        // connect 안에서 바로 onConnected 가 불릴 수 있어 기다림을 먼저 건다
        timer = phone.later(CONNECT_MS) {
            timer = null
            answer() // 폰 마이크로라도 듣는다
            retry()
        }
        phone.connect()
    }

    private fun retry() {
        stopTimer()
        if (tries < TRIES) timer = phone.later(RETRY_MS, ::acquire)
    }

    private fun release() {
        timer = null
        if (!held) return
        held = false
        phone.disconnect()
        if (connected) {
            connected = false
            phone.changed(false)
        }
    }

    private fun answer() {
        val r = ready
        ready = null
        r?.invoke()
    }

    private fun stopTimer() {
        timer?.invoke()
        timer = null
    }

    companion object {
        /** 웹의 재생이 마이크가 닫히기를 기다리는 시간(route.ts WAIT_MS)보다 짧게 */
        const val CONNECT_MS = 2500L
        const val RETRY_MS = 1500L
        const val RELEASE_MS = 250L
        const val AFTER_CALL_MS = 1000L
        const val TRIES = 3
    }
}
