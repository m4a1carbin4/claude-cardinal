package dev.cardinal.stage

import android.util.Log
import java.time.LocalTime
import java.time.temporal.ChronoUnit

/**
 * 소리 길 진단. `adb logcat -s CardinalAudio` 또는 앱 아이콘을 길게 눌러 `소리 진단`.
 * 앱을 끄면 지워진다. 기기 이름과 주소는 남기지 않는다.
 */
object SoundLog {
    const val TAG = "CardinalAudio"
    private const val MAX = 300
    private val lines = ArrayDeque<String>()

    @Synchronized
    fun add(text: String) {
        Log.i(TAG, text)
        if (lines.size == MAX) lines.removeFirst()
        lines += "${LocalTime.now().truncatedTo(ChronoUnit.MILLIS)} $text"
    }

    @Synchronized
    fun text() = lines.joinToString("\n")
}
