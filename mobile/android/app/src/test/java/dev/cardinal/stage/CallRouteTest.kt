package dev.cardinal.stage

import org.junit.Assert.assertEquals
import org.junit.Test

class CallRouteTest {
    private class Phone : CallPhone {
        override var busy = false
        override var headset = true
        val log = mutableListOf<String>()
        private var now = 0L
        private val tasks = mutableListOf<Pair<Long, () -> Unit>>()

        override fun connect() { log += "connect" }
        override fun disconnect() { log += "disconnect" }
        override fun changed(connected: Boolean) { log += if (connected) "on" else "off" }
        override fun later(ms: Long, task: () -> Unit): () -> Unit {
            val entry = now + ms to task
            tasks += entry
            return { tasks.removeAll { it === entry } }
        }

        fun pass(ms: Long) {
            val end = now + ms
            while (true) {
                val next = tasks.filter { it.first <= end }.minByOrNull { it.first } ?: break
                tasks.removeAll { it === next }
                now = next.first
                next.second()
            }
            now = end
        }

        fun take() = log.toList().also { log.clear() }
    }

    private val phone = Phone()
    private val route = CallRoute(phone)
    private fun open() = route.open { phone.log += "ready" }

    @Test fun `붙은 뒤에 마이크를 열고 닫으면 놓는다`() {
        open()
        assertEquals(listOf("connect"), phone.take())
        phone.pass(800)
        route.onConnected(true)
        assertEquals(listOf("on", "ready"), phone.take())
        route.close()
        assertEquals(emptyList<String>(), phone.take())
        phone.pass(CallRoute.RELEASE_MS)
        assertEquals(listOf("disconnect", "off"), phone.take())
        phone.pass(60_000)
        assertEquals(emptyList<String>(), phone.take())
    }

    @Test fun `블루투스가 없으면 바로 열고 아무것도 바꾸지 않는다`() {
        phone.headset = false
        open()
        route.close()
        route.reset()
        phone.pass(60_000)
        assertEquals(listOf("ready"), phone.take())
    }

    @Test fun `안 붙으면 폰 마이크로 열고 세 번까지만 해 본다`() {
        open()
        phone.pass(60_000)
        assertEquals(listOf("connect", "ready", "connect", "connect"), phone.take())
    }

    @Test fun `듣는 중에 차가 붙으면 갈아타고 떨어지면 놓는다`() {
        phone.headset = false
        open()
        phone.take()
        phone.headset = true
        route.onDevices()
        route.onDevices() // 기기 하나에 여러 번 온다
        route.onConnected(true)
        assertEquals(listOf("connect", "on"), phone.take())
        phone.headset = false
        route.onDevices()
        assertEquals(listOf("disconnect", "off"), phone.take())
    }

    @Test fun `전화가 오면 놓고 끝나면 다시 잡는다`() {
        open()
        route.onConnected(true)
        phone.take()
        phone.busy = true
        route.onBusy()
        route.onConnected(false)
        route.onDevices()
        phone.pass(60_000)
        assertEquals(listOf("disconnect", "off"), phone.take())
        phone.busy = false
        route.onBusy()
        phone.pass(CallRoute.AFTER_CALL_MS)
        assertEquals(listOf("connect"), phone.take())
    }

    @Test fun `통화 중에 듣기를 켜면 기다리지 않고 통화가 끝난 뒤에 잡는다`() {
        phone.busy = true
        open()
        assertEquals(listOf("ready"), phone.take())
        phone.busy = false
        route.onBusy()
        phone.pass(CallRoute.AFTER_CALL_MS)
        assertEquals(listOf("connect"), phone.take())
    }

    @Test fun `통화가 끝나기 전에 듣기를 끄면 잡지 않는다`() {
        open()
        route.onConnected(true)
        phone.busy = true
        route.onBusy()
        route.close()
        phone.take()
        phone.busy = false
        route.onBusy()
        phone.pass(60_000)
        assertEquals(emptyList<String>(), phone.take())
    }

    @Test fun `차에서 끊으면 세 번까지만 다시 해 본다`() {
        open()
        repeat(5) {
            route.onConnected(true)
            route.onConnected(false)
            phone.pass(CallRoute.RETRY_MS)
        }
        assertEquals(3, phone.take().count { it == "connect" })
    }

    @Test fun `닫자마자 다시 열면 끊지 않고 이어 쓴다`() {
        open()
        route.onConnected(true)
        phone.take()
        route.close()
        phone.pass(100)
        open()
        phone.pass(60_000)
        assertEquals(listOf("ready"), phone.take())
    }

    @Test fun `붙는 중에 닫으면 답하지 않고 놓는다`() {
        open()
        route.close()
        phone.pass(60_000)
        assertEquals(listOf("connect", "disconnect"), phone.take())
    }
}
