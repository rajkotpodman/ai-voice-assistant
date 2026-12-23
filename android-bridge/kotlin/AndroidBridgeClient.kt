package com.aivoiceassistant.bridge

import org.json.JSONObject
import java.net.URI

/**
 * Lightweight LAN / USB-tether Android WebSocket client reference
 * paired with vendor/voxpilot (MIT) for live PC screen view & voice forwarding.
 */
class AndroidBridgeClient(
    private val pcLanIp: String,
    private val port: Int = 9455,
    private val onScreenFrameBase64: (String) -> Unit,
    private val onAiReply: (String) -> Unit
) {
    fun buildWsUri(): URI = URI("ws://$pcLanIp:$port")

    fun buildRegisterPayload(): String =
        JSONObject().put("type", "register_android").toString()

    fun buildVoiceCommandPayload(text: String): String =
        JSONObject()
            .put("type", "voice_text")
            .put("text", text)
            .toString()

    fun handleServerJson(rawJson: String) {
        val obj = JSONObject(rawJson)
        when (obj.optString("type")) {
            "screen_frame" -> onScreenFrameBase64(obj.optString("data"))
            "ai_reply" -> onAiReply(obj.optString("text"))
        }
    }
}
