package dev.cardinal.stage

import org.junit.Assert.assertEquals
import org.junit.Test

class DownloadsTest {
    @Test fun `서버가 준 이름을 쓴다`() {
        assertEquals("a b.apk", fileName("""attachment; filename="a b.apk"""", "/x/other"))
        assertEquals("a.txt", fileName("attachment; filename=a.txt; size=3", null))
    }

    @Test fun `한글 이름과 더하기 기호`() =
        assertEquals("보고서 1+2.pdf", fileName("attachment; filename*=utf-8''%EB%B3%B4%EA%B3%A0%EC%84%9C%201%2B2.pdf", null))

    @Test fun `이름이 없거나 깨졌으면 드라이브 경로에서`() {
        assertEquals("영상.mp4", fileName(null, "/shared/영상.mp4"))
        assertEquals("b.zip", fileName("attachment; filename*=utf-8''%ZZ", "/shared/b.zip"))
        assertEquals("download", fileName("", null))
    }

    @Test fun `다른 폴더로 나가지 못한다`() =
        assertEquals("_.._evil.sh", fileName("attachment; filename*=utf-8''..%2F..%2Fevil.sh", null))

    @Test fun `다운로드 관리자가 못 다루는 글자는 바꾼다`() =
        assertEquals("C_ 50_.pdf", fileName("attachment; filename*=utf-8''C%23%2050%25.pdf", null))
}
