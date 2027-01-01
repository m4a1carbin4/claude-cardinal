package dev.cardinal.stage

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

class StageFeedTest {
    private fun msg(id: String, at: String, channel: String = "claude") = StageMessage(id, channel, "글", 0, at)

    // ---- 미리보기 ----

    @Test fun previewDropsTagsAndMarkdown() {
        assertEquals("네, 선생님! 끝났어요.", preview("[emo:03] 네, 선생님!\n\n[emo:12]끝났어요."))
        assertEquals("제목 굵게 코드 링크 항목", preview("# 제목\n**굵게** `코드` [링크](https://x.y)\n- 항목"))
        assertEquals("앞 (코드) 뒤", preview("앞\n```kt\nval a = 1\n```\n뒤"))
        assertEquals("a[0] 과 2 * 3 * 4", preview("a[0] 과 2 * 3 * 4"))
    }

    @Test fun previewCutsLongText() {
        assertEquals(160, preview("가".repeat(500))!!.length)
        assertTrue(preview("가".repeat(500))!!.endsWith("…"))
        assertEquals("가".repeat(160), preview("가".repeat(160)))
        val cut = preview("가".repeat(158) + "😀😀😀")!!
        assertFalse(cut.dropLast(1).last().isHighSurrogate())
    }

    @Test fun previewWithoutText() {
        assertEquals("파일 2개", preview("[emo:01]", files = 2))
        assertNull(preview("[emo:01] "))
    }

    // ---- 알릴지 ----

    @Test fun noAlertForTheChannelOnScreen() {
        val screen = Screen(visible = true, onStage = true, channel = "agy")
        assertEquals(Alert.NONE, alertFor("agy", screen, voice = false))
        assertEquals(Alert.NONE, alertFor("agy", screen, voice = true))
        assertEquals(Alert.POPUP, alertFor("claude", screen, voice = false))
        assertEquals(Alert.POPUP, alertFor("agy", screen.copy(onStage = false), voice = false))
    }

    @Test fun alertInBackground() {
        val screen = Screen(visible = false, onStage = true, channel = "agy")
        assertEquals(Alert.POPUP, alertFor("agy", screen, voice = false))
        assertEquals(Alert.SILENT, alertFor("agy", screen, voice = true))
        assertEquals(Alert.POPUP, alertFor("claude", screen, voice = true))
        assertEquals(Alert.POPUP, alertFor("agy", Screen(), voice = false))
    }

    @Test fun oldWebDoesNotReportItsChannel() =
        assertEquals(Alert.NONE, alertFor("codex", Screen(visible = true, onStage = true), voice = false))

    // ---- 다시 붙기 ----

    @Test fun backoffDoublesUpToTheCap() {
        val r = Random(1)
        for (i in 0..200) {
            val base = if (i < 7) 1000L shl i else MAX_BACKOFF_MS
            assertTrue("$i", backoffMs(i, r) in (base * 0.8).toLong()..(base * 1.2).toLong())
        }
    }

    // ---- 받은 것 ----

    @Test fun firstHelloIsNotNews() {
        val r = Received()
        assertTrue(r.hello(listOf(msg("a", "2026-01-01T00:00:00.000Z"))).isEmpty())
        assertFalse(r.live(msg("a", "2026-01-01T00:00:00.000Z")))
        assertTrue(r.live(msg("b", "2026-01-01T00:00:01.000Z")))
    }

    @Test fun helloAfterADropReturnsOnlyMissed() {
        val a = msg("a", "2026-01-01T00:00:00.000Z")
        val b = msg("b", "2026-01-01T00:00:01.000Z")
        val c = msg("c", "2026-01-01T00:00:02.000Z", "agy")
        val before = Received().apply { hello(listOf(a)); live(b) }
        // 앱이 죽었다 살아나도 이어진다
        val r = Received(before.ids, before.since)
        assertEquals(listOf(c), r.hello(listOf(a, b, c)))
        assertTrue(r.hello(listOf(a, b, c)).isEmpty())
        val older = msg("z", "2025-12-31T00:00:00.000Z")
        assertTrue(r.hello(listOf(older, c)).isEmpty())
    }

    @Test fun emptyServerThenFirstMessage() {
        val r = Received().apply { hello(emptyList()) }
        assertEquals(1, Received(r.ids, r.since).hello(listOf(msg("a", "2026-01-01T00:00:00.000Z"))).size)
    }

    // ---- 서버가 보낸 글 ----

    @Test fun parsesSessionMessagesOnly() {
        val live = """{"type":"message","channel":"agy","message":{"id":"stg_1","from":"session","at":"t","text":"안녕","event_id":null,"files":[{"filename":"a"}]}}"""
        assertEquals(Feed.Live(StageMessage("stg_1", "agy", "안녕", 1, "t")), parseFeed(live))
        assertEquals(Feed.Other, parseFeed(live.replace("session", "user")))
        assertEquals(Feed.Other, parseFeed(live.replace("agy", "other")))
        assertEquals(Feed.Other, parseFeed("""{"type":"channels","channels":[]}"""))
        assertEquals(Feed.Other, parseFeed("글자"))
    }

    @Test fun parsesHello() {
        val feed = parseFeed(
            """{"type":"hello","history":{"claude":[{"id":"u","from":"user","at":"1","text":"q","files":[]},{"id":"s","from":"session","at":"3","text":"a","files":[]}],
               "codex":[{"id":"p","from":"session","at":"2","text":"b","files":[]}]}}""",
        )
        assertEquals(listOf("p", "s"), (feed as Feed.Hello).history.map { it.id })
    }
}
