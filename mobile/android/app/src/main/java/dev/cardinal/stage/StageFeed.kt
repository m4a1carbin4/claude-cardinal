package dev.cardinal.stage

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import kotlin.random.Random

/** 스테이지 채널과 캐릭터 이름 (web/src/stage-page/main.ts 와 같음) */
val STAGE_CHANNELS = linkedMapOf("claude" to "아로나", "agy" to "프라나", "codex" to "코덱스")

/** 세션이 스테이지로 보낸 말 하나. [at] 은 서버 시각(ISO, UTC)이라 글자 순서가 곧 시간 순서 */
data class StageMessage(val id: String, val channel: String, val text: String, val files: Int, val at: String)

sealed interface Feed {
    /** 붙자마자 오는 최근 기록 */
    data class Hello(val history: List<StageMessage>) : Feed
    data class Live(val message: StageMessage) : Feed
    data object Other : Feed
}

/** /ws/stage 가 보낸 글 읽기. 사용자가 보낸 말과 모르는 채널은 뺀다. */
fun parseFeed(raw: String): Feed = try {
    val m = JSONObject(raw)
    when (m.optString("type")) {
        "hello" -> {
            val history = m.optJSONObject("history") ?: JSONObject()
            Feed.Hello(STAGE_CHANNELS.keys.flatMap { c ->
                val list = history.optJSONArray(c) ?: JSONArray()
                (0 until list.length()).mapNotNull { fromSession(c, list.optJSONObject(it)) }
            }.sortedBy { it.at })
        }
        "message" -> fromSession(m.optString("channel"), m.optJSONObject("message"))?.let { Feed.Live(it) } ?: Feed.Other
        else -> Feed.Other
    }
} catch (_: JSONException) {
    Feed.Other
}

private fun fromSession(channel: String, m: JSONObject?): StageMessage? {
    if (m == null || channel !in STAGE_CHANNELS || m.optString("from") != "session") return null
    val id = m.optString("id")
    if (id.isEmpty()) return null
    return StageMessage(id, channel, m.optString("text"), m.optJSONArray("files")?.length() ?: 0, m.optString("at"))
}

/**
 * 어디까지 받았는지. 다시 붙었을 때 끊긴 사이 온 말만 골라낸다.
 * [since] 보다 오래된 것은 처음 보는 ID 라도 새 말이 아니다 (기록이 지워져 더 옛것이 딸려 온 경우).
 */
class Received(ids: Collection<String> = emptyList(), since: String = "") {
    private val seen = LinkedHashSet(ids)
    var since = since
        private set
    val ids: Set<String> get() = seen

    /** 처음 붙은 것이면 지난 기록을 전부 읽은 셈 친다 */
    fun hello(history: List<StageMessage>): List<StageMessage> {
        val fresh = if (since.isEmpty()) emptyList() else history.filter { it.id !in seen && it.at >= since }
        seen.clear()
        history.forEach { seen += it.id }
        since = maxOf(since, history.maxOfOrNull { it.at } ?: NOTHING_YET)
        return fresh
    }

    fun live(m: StageMessage): Boolean {
        if (!seen.add(m.id)) return false
        since = maxOf(since, m.at)
        while (seen.size > MAX) seen.remove(seen.first())
        return true
    }

    private companion object {
        const val MAX = 500
        const val NOTHING_YET = "0" // 기록이 빈 서버: 다음부터 오는 것은 모두 새 말
    }
}

private val EMO = Regex("""\[emo:[^\]]*]\s*""")
private val IMAGE = Regex("""!\[[^\]]*]\([^)]*\)""")
private val LINK = Regex("""\[([^\]]+)]\([^)]*\)""")
private val CODE_BLOCK = Regex("""```[\s\S]*?(```|$)""")
private val LINE_MARK = Regex("""(?m)^\s*(#{1,6}\s+|>\s?|[-*+]\s+)""")
private val BOLD = Regex("""(\*\*|__)(.+?)\1""")
private val INLINE_CODE = Regex("`([^`]+)`")
private val SPACE = Regex("""\s+""")

/** 알림에 보일 짧은 글. 표정 태그와 마크다운 표시를 뺀다. 보일 것이 없으면 null */
fun preview(text: String, files: Int = 0, max: Int = 160): String? {
    val plain = text.replace(EMO, "")
        .replace(CODE_BLOCK, " (코드) ")
        .replace(IMAGE, "")
        .replace(LINK, "$1")
        .replace(LINE_MARK, "")
        .replace(BOLD, "$2")
        .replace(INLINE_CODE, "$1")
        .replace(SPACE, " ")
        .trim()
    if (plain.isEmpty()) return if (files > 0) "파일 ${files}개" else null
    if (plain.length <= max) return plain
    // 이모지 같은 두 칸짜리 글자의 가운데를 자르지 않게
    val end = if (plain[max - 2].isHighSurrogate()) max - 2 else max - 1
    return plain.substring(0, end).trimEnd() + "…"
}

/** 지금 화면. [channel] 은 페이지가 알려 준 것이고, 알려 주지 않는 옛 웹이면 null */
data class Screen(val visible: Boolean = false, val onStage: Boolean = false, val channel: String? = null)

enum class Alert { NONE, SILENT, POPUP }

/**
 * 보고 있는 채널이면 알리지 않는다. 화면이 꺼진 채 그 채널과 음성으로 대화 중이면 페이지가 답을 읽어 주므로
 * 소리와 팝업 없이 남기기만 한다.
 */
fun alertFor(channel: String, screen: Screen, voice: Boolean): Alert {
    val current = screen.onStage && (screen.channel == null || screen.channel == channel)
    return when {
        current && screen.visible -> Alert.NONE
        current && voice -> Alert.SILENT
        else -> Alert.POPUP
    }
}

const val MAX_BACKOFF_MS = 120_000L

/** 다시 붙기까지 기다릴 시간: 1초부터 두 배씩 2분까지, ±20% 흩뜨림 */
fun backoffMs(attempt: Int, random: Random = Random): Long {
    val base = (1000L shl attempt.coerceIn(0, 10)).coerceAtMost(MAX_BACKOFF_MS)
    return (base * random.nextDouble(0.8, 1.2)).toLong()
}
