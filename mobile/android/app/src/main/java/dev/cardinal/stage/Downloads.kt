package dev.cardinal.stage

import android.app.DownloadManager
import android.content.Context
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.util.Log
import android.widget.Toast
import dev.cardinal.stage.VoiceService.Companion.TAG
import java.net.URLDecoder

/** 웹뷰는 파일을 스스로 받지 않는다. 시스템 다운로드에 맡기면 진행 알림이 뜨고 앱을 나가도 이어서 받는다. */
object Downloads {
    fun start(context: Context, url: Uri, disposition: String?, mime: String?) {
        val name = fileName(disposition, url.getQueryParameter("path") ?: url.lastPathSegment)
        val message = try {
            val request = DownloadManager.Request(url)
                .setTitle(name)
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            if (!mime.isNullOrEmpty()) request.setMimeType(mime)
            // Android 9 까지는 공용 폴더에 쓰려면 저장소 권한이 필요해 앱 폴더에 둔다 (알림을 누르면 열린다)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
            } else {
                request.setDestinationInExternalFilesDir(context, Environment.DIRECTORY_DOWNLOADS, name)
            }
            context.getSystemService(DownloadManager::class.java).enqueue(request)
            "받는 중: $name"
        } catch (e: RuntimeException) { // 다운로드 관리자가 꺼져 있거나 저장할 곳이 없음
            Log.e(TAG, "받기 실패: ${e.javaClass.simpleName}") // 주소에 토큰이 있어 내용은 남기지 않는다
            "받지 못했습니다: $name"
        }
        Toast.makeText(context, message, Toast.LENGTH_SHORT).show()
    }
}

private val EXTENDED = Regex("""filename\*\s*=\s*utf-8'[^']*'([^;]+)""", RegexOption.IGNORE_CASE)
private val PLAIN = Regex("""filename\s*=\s*(?:"([^"]*)"|([^;]+))""", RegexOption.IGNORE_CASE)
private val UNSAFE = Regex("""[\\/:*?"<>|#%\p{Cntrl}]""") // 다운로드 관리자가 '#' 은 뒤를 잘라 버리고 '%' 는 거절한다

/** 서버는 한글 이름을 filename*=utf-8''… 로 보내는데 URLUtil.guessFileName 은 이를 못 읽는 버전이 많다 */
internal fun fileName(disposition: String?, path: String?): String {
    val header = disposition.orEmpty()
    val name = EXTENDED.find(header)?.let { decode(it.groupValues[1].trim()) }
        ?: PLAIN.find(header)?.let { m -> m.groupValues[1].ifEmpty { m.groupValues[2] } }
        ?: path?.substringAfterLast('/')
    return name.orEmpty().replace(UNSAFE, "_").trim().trimStart('.').ifEmpty { "download" }
}

private fun decode(text: String): String? = try {
    URLDecoder.decode(text.replace("+", "%2B"), "UTF-8")
} catch (_: IllegalArgumentException) {
    null
}
