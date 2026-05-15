// Com0 core client — pure Kotlin, no Android deps. JVM-friendly so it
// runs the same in a backend, a CI script, or behind the Android lib.
//
// We use HttpURLConnection over OkHttp here on purpose. OkHttp is great
// but adds 1.5 MB to an Android app's method count. The control-plane
// API surface we care about is tiny — POST/GET with auth + JSON — and
// the platform's built-in client handles it without a dep. Apps that
// already pull OkHttp can drop in a custom transport via Com0Config.

package com.com0

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.encodeToString
import kotlinx.serialization.serializer
import java.io.BufferedReader
import java.io.IOException
import java.io.InputStreamReader
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets
import java.util.UUID
import kotlin.math.min
import kotlin.math.pow
import kotlin.random.Random
import kotlin.time.Duration.Companion.seconds

class Com0Exception(
    val status: Int,
    val code: String?,
    message: String,
    val requestId: String?,
) : RuntimeException("Com0 $status ${code ?: "-"}: $message")

data class Com0Config(
    val apiKey: String,
    val tenantId: String,
    val projectId: String,
    val baseUrl: String = "https://api.com0.dev",
    val maxRetries: Int = 3,
    val timeoutMs: Int = 30_000,
)

class Com0Client(private val config: Com0Config) {
    private val json = Json {
        encodeDefaults = false
        ignoreUnknownKeys = true
    }

    suspend fun send(message: SendMessage, idempotencyKey: String? = null): SentMessage =
        request(
            method = "POST",
            path = "/v1/tenants/${config.tenantId}/projects/${config.projectId}/messages",
            body = json.encodeToString(serializer(), message),
            idempotencyKey = idempotencyKey ?: UUID.randomUUID().toString(),
        )

    suspend fun get(messageId: String): SentMessage =
        request(
            method = "GET",
            path = "/v1/tenants/${config.tenantId}/projects/${config.projectId}/messages/$messageId",
            body = null,
        )

    suspend fun startOtp(channel: VerifyChannel, identifier: String): VerifyStart =
        request(
            method = "POST",
            path = "/v1/tenants/${config.tenantId}/projects/${config.projectId}/verify/otp/start",
            body = json.encodeToString(
                serializer(),
                StartOtpReq(channel = channel.wire, identifier = identifier),
            ),
        )

    suspend fun checkOtp(identifier: String, code: String): VerifyCheck =
        request(
            method = "POST",
            path = "/v1/tenants/${config.tenantId}/projects/${config.projectId}/verify/otp/check",
            body = json.encodeToString(serializer(), CheckOtpReq(identifier, code)),
        )

    suspend fun registerDevice(
        contactId: String,
        token: String,
        transport: String = "fcm",
        appId: String,
    ): Map<String, String> =
        request(
            method = "POST",
            path = "/v1/tenants/${config.tenantId}/projects/${config.projectId}/devices",
            body = json.encodeToString(
                serializer(),
                DeviceRegistrationReq(contactId, token, transport, appId),
            ),
            idempotencyKey = "$contactId:$token",
        )

    private suspend inline fun <reified R> request(
        method: String,
        path: String,
        body: String?,
        idempotencyKey: String? = null,
    ): R = withContext(Dispatchers.IO) {
        var attempt = 0
        var lastError: Throwable? = null
        while (attempt <= config.maxRetries) {
            try {
                val raw = executeOnce(method, path, body, idempotencyKey)
                return@withContext json.decodeFromString<R>(serializer(), raw)
            } catch (e: Com0Exception) {
                lastError = e
                if (e.status in 500..599 || e.status == 429) {
                    if (attempt < config.maxRetries) {
                        Thread.sleep(backoff(attempt))
                        attempt++
                        continue
                    }
                }
                throw e
            } catch (e: IOException) {
                lastError = e
                if (attempt < config.maxRetries) {
                    Thread.sleep(backoff(attempt))
                    attempt++
                    continue
                }
                throw e
            }
        }
        throw lastError ?: IllegalStateException("retries exhausted")
    }

    private fun executeOnce(
        method: String,
        path: String,
        body: String?,
        idempotencyKey: String?,
    ): String {
        val url = URL(config.baseUrl.trimEnd('/') + path)
        val conn = url.openConnection() as HttpURLConnection
        conn.requestMethod = method
        conn.connectTimeout = config.timeoutMs
        conn.readTimeout = config.timeoutMs
        conn.setRequestProperty("Authorization", "Bearer ${config.apiKey}")
        conn.setRequestProperty("Accept", "application/json")
        conn.setRequestProperty("User-Agent", "com0-android/0.1.0")
        if (idempotencyKey != null) {
            conn.setRequestProperty("Idempotency-Key", idempotencyKey)
        }
        if (body != null) {
            conn.doOutput = true
            conn.setRequestProperty("Content-Type", "application/json")
            OutputStreamWriter(conn.outputStream, StandardCharsets.UTF_8).use { it.write(body) }
        }
        val status = conn.responseCode
        val stream = if (status in 200..299) conn.inputStream else conn.errorStream
        val raw = stream?.let {
            BufferedReader(InputStreamReader(it, StandardCharsets.UTF_8)).use { r -> r.readText() }
        } ?: ""
        if (status in 200..299) return raw

        val parsed = runCatching { json.decodeFromString<ApiError>(serializer(), raw) }.getOrNull()
        throw Com0Exception(
            status = status,
            code = parsed?.code,
            message = parsed?.message ?: raw.ifBlank { "Com0 $status" },
            requestId = conn.getHeaderField("X-Request-ID"),
        )
    }

    private fun backoff(attempt: Int): Long {
        val base = 250L * 2.0.pow(attempt.toDouble()).toLong()
        val jitter = Random.nextLong(0, base.coerceAtLeast(1))
        return min(base + jitter, 30_000L)
    }
}
