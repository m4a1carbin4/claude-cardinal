package dev.cardinal.stage

import android.content.Context
import android.util.AttributeSet
import android.view.View
import com.getcapacitor.CapacitorWebView

/**
 * 화면이 꺼지거나 다른 앱으로 가도, 음성을 쓰는 동안은 페이지를 보이는 상태로 둔다.
 * Chromium 은 숨겨지고 소리가 안 나는 페이지를 1분 뒤 얼린다. 마이크로 듣는 중이어도 예외가 아니다.
 */
class StageWebView(context: Context, attrs: AttributeSet?) : CapacitorWebView(context, attrs) {
    private var windowState = View.VISIBLE

    var keepAwake = false
        set(on) {
            if (field == on) return
            field = on
            super.onWindowVisibilityChanged(if (on) View.VISIBLE else windowState)
        }

    override fun onWindowVisibilityChanged(visibility: Int) {
        windowState = visibility
        super.onWindowVisibilityChanged(if (keepAwake) View.VISIBLE else visibility)
    }
}
