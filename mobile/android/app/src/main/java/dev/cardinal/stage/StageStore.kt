package dev.cardinal.stage

import android.content.Context
import android.net.Uri
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import android.util.Log
import dev.cardinal.stage.VoiceService.Companion.TAG
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** 서버 주소, 토큰, 알림 설정, 어디까지 받았는지. 백업에는 들어가지 않는다 (allowBackup=false). */
class StageStore(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences("stage", Context.MODE_PRIVATE)

    /** …/stage, 토큰 없음 */
    val server: String? get() = prefs.getString("server", null)

    /** 토큰은 이 기기 밖으로 꺼낼 수 없는 키(Android Keystore)로 암호화해 둔다 */
    val token: String? get() = prefs.getString("token", null)?.let(::decrypt)

    var notify by flag("notify", true)
    var askedNotification by flag("asked_notify_v2", false)
    var askedBattery by flag("asked_battery", false)
    var askedBluetooth by flag("asked_bluetooth", false)

    fun setServer(url: Uri) {
        val clean = url.buildUpon().clearQuery().build().toString()
        val token = url.getQueryParameter("token")?.ifEmpty { null }
        val edit = prefs.edit().putString("server", clean)
        if (clean != server) edit.remove("token").remove("seen").remove("since")
        if (token != null) edit.putString("token", encrypt(token))
        edit.apply()
    }

    var received: Received
        get() = Received(prefs.getString("seen", null)?.split(' ')?.filter { it.isNotEmpty() }.orEmpty(), prefs.getString("since", null).orEmpty())
        set(r) = prefs.edit().putString("seen", r.ids.joinToString(" ")).putString("since", r.since).apply()

    /** 알림을 껐다 켜면 꺼 둔 사이의 말은 알리지 않는다 */
    fun forgetReceived() = prefs.edit().remove("seen").remove("since").apply()

    private fun flag(key: String, default: Boolean) = object : kotlin.properties.ReadWriteProperty<StageStore, Boolean> {
        override fun getValue(thisRef: StageStore, property: kotlin.reflect.KProperty<*>) = prefs.getBoolean(key, default)
        override fun setValue(thisRef: StageStore, property: kotlin.reflect.KProperty<*>, value: Boolean) =
            prefs.edit().putBoolean(key, value).apply()
    }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance(KEYSTORE).apply { load(null) }
        (store.getKey(KEY, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE).apply {
            init(
                KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .build(),
            )
        }.generateKey()
    }

    private fun encrypt(text: String): String {
        val cipher = Cipher.getInstance(CIPHER).apply { init(Cipher.ENCRYPT_MODE, key()) }
        return Base64.encodeToString(cipher.iv + cipher.doFinal(text.toByteArray()), Base64.NO_WRAP)
    }

    private fun decrypt(saved: String): String? = try {
        val bytes = Base64.decode(saved, Base64.NO_WRAP)
        val cipher = Cipher.getInstance(CIPHER).apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, bytes, 0, IV)) }
        String(cipher.doFinal(bytes, IV, bytes.size - IV))
    } catch (e: Exception) {
        Log.e(TAG, "저장한 토큰을 못 읽음: ${e.javaClass.simpleName}")
        null
    }

    private companion object {
        const val KEYSTORE = "AndroidKeyStore"
        const val KEY = "stage_token"
        const val CIPHER = "AES/GCM/NoPadding"
        const val IV = 12
    }
}
