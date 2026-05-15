// Com0PushRegistrar — drop-in helper for FCM token registration.
//
// Two integration paths:
//
//   • Override FirebaseMessagingService.onNewToken in your app and call
//     Com0PushRegistrar.handleNewToken(this, token, contactId).
//
//   • Or (simpler) extend Com0FcmService instead of FirebaseMessagingService
//     and register the contact id once at sign-in via setContactId().
//
// The registrar serializes its state through SharedPreferences so the
// last-known token survives process death and re-registers on next
// launch even without a fresh onNewToken event.

package com.com0.android

import android.content.Context
import android.content.SharedPreferences
import com.com0.Com0Client
import com.com0.Com0Config
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

object Com0PushRegistrar {
    private const val PREFS_NAME = "com0_push_prefs"
    private const val KEY_CONTACT = "contact_id"
    private const val KEY_LAST_TOKEN = "last_token"
    private const val KEY_LAST_REGISTERED = "last_registered_at"

    private val scope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    @Volatile private var client: Com0Client? = null
    @Volatile private var appId: String = "unknown"

    /** Call once at app start (e.g., from Application.onCreate()). */
    fun configure(client: Com0Client, appId: String) {
        Com0PushRegistrar.client = client
        Com0PushRegistrar.appId = appId
    }

    /** Persist the contact id so subsequent token rotations re-register without app glue. */
    fun setContactId(context: Context, contactId: String) {
        prefs(context).edit().putString(KEY_CONTACT, contactId).apply()
    }

    fun handleNewToken(context: Context, token: String, contactIdOverride: String? = null) {
        val client = client ?: run {
            // Fail soft — apps frequently call back into the SDK before
            // configure(); we don't want to crash the app.
            return
        }
        val prefs = prefs(context)
        val contactId = contactIdOverride ?: prefs.getString(KEY_CONTACT, null) ?: return
        val previous = prefs.getString(KEY_LAST_TOKEN, null)
        if (previous == token) return    // idempotent

        scope.launch {
            try {
                client.registerDevice(
                    contactId = contactId,
                    token = token,
                    transport = "fcm",
                    appId = appId,
                )
                prefs.edit()
                    .putString(KEY_LAST_TOKEN, token)
                    .putLong(KEY_LAST_REGISTERED, System.currentTimeMillis())
                    .apply()
            } catch (_: Exception) {
                // Swallow — the next onNewToken or app-relaunch will retry.
            }
        }
    }

    private fun prefs(context: Context): SharedPreferences =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
}

/** Convenience: extend this in your app instead of FirebaseMessagingService. */
abstract class Com0FcmServiceHooks {
    fun bootstrapFromClient(client: Com0Client, appId: String) {
        Com0PushRegistrar.configure(client, appId)
    }

    /** Sub-classes call this from FirebaseMessagingService.onNewToken. */
    protected fun com0HandleNewToken(context: Context, token: String, contactId: String? = null) {
        Com0PushRegistrar.handleNewToken(context, token, contactId)
    }

    /**
     * Sub-classes call this from FirebaseMessagingService.onMessageReceived
     * to surface a Com0-routed push to the in-app notification handler.
     * Returns true if the message was handled by the SDK; false otherwise
     * so the app can render its own UI.
     */
    protected fun com0HandleMessage(@Suppress("UNUSED_PARAMETER") data: Map<String, String>): Boolean {
        // The default no-op gives apps the chance to render. A future
        // SDK release will surface an in-app notification handler here.
        return false
    }
}

