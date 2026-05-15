// Wire shapes for the Android core SDK. Same shape as the iOS SDK so
// the API docs apply 1:1 to either platform.

package com.com0

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable

@Serializable
enum class Channel {
    @SerialName("EMAIL") EMAIL,
    @SerialName("SMS") SMS,
    @SerialName("WHATSAPP") WHATSAPP,
    @SerialName("PUSH") PUSH,
    @SerialName("VOICE") VOICE,
    @SerialName("RCS") RCS,
}

enum class VerifyChannel(val wire: String) {
    SMS("SMS"),
    EMAIL("EMAIL"),
    VOICE("VOICE"),
}

@Serializable
data class SendMessage(
    val channel: Channel,
    val to: String,
    val from: String? = null,
    val subject: String? = null,
    val html: String? = null,
    val text: String? = null,
    val title: String? = null,
    val body: String? = null,
    val media: List<String>? = null,
    val template: TemplateRef? = null,
    val scheduledFor: String? = null,
) {
    companion object {
        fun sms(to: String, text: String, from: String? = null) =
            SendMessage(channel = Channel.SMS, to = to, from = from, text = text)

        fun email(to: String, subject: String, html: String? = null, text: String? = null, from: String? = null) =
            SendMessage(channel = Channel.EMAIL, to = to, from = from, subject = subject, html = html, text = text)

        fun push(toToken: String, title: String, body: String) =
            SendMessage(channel = Channel.PUSH, to = toToken, title = title, body = body)

        fun whatsapp(to: String, text: String) =
            SendMessage(channel = Channel.WHATSAPP, to = to, text = text)
    }
}

@Serializable
data class TemplateRef(
    val name: String,
    val language: String,
    val components: List<Map<String, String>>? = null,
)

@Serializable
data class SentMessage(
    val id: String,
    val status: String,
    val channel: Channel,
    val createdAt: String? = null,
)

@Serializable
data class StartOtpReq(val channel: String, val identifier: String)

@Serializable
data class CheckOtpReq(val identifier: String, val code: String)

@Serializable
data class VerifyStart(
    val id: String,
    val channel: String,
    val identifier: String,
    val expiresAt: String,
    val length: Int? = null,
)

@Serializable
data class VerifyCheck(val status: String, val remainingAttempts: Int? = null)

@Serializable
data class DeviceRegistrationReq(
    val contactId: String,
    val token: String,
    val transport: String,
    val appId: String,
)

@Serializable
data class ApiError(val code: String? = null, val message: String)
