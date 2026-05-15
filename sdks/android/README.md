# Com0 Android SDK

Two artifacts:

- `com0-core` — pure Kotlin (JVM). Use it from a backend, a CI script, or behind the Android lib.
- `com0-android` — Android Library (AAR) with the FCM push registrar.

## Install

```kotlin
implementation("com.com0:com0-android:0.1.0")
// or, if you only need JVM:
implementation("com.com0:com0-core:0.1.0")
```

## Quickstart

```kotlin
import com.com0.*
import kotlinx.coroutines.runBlocking

val client = Com0Client(Com0Config(
    apiKey = BuildConfig.COM0_API_KEY,
    tenantId = "ten_abc",
    projectId = "proj_xyz",
))

runBlocking {
    val sent = client.send(SendMessage.sms(to = "+15555550123", text = "Hello"))
    println("${sent.id} ${sent.status}")
}
```

## Push registration

```kotlin
import com.com0.android.Com0PushRegistrar

class MyApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Com0PushRegistrar.configure(client, appId = packageName)
    }
}

class SignInActivity : AppCompatActivity() {
    fun onSignIn(userId: String) {
        Com0PushRegistrar.setContactId(this, userId)
    }
}

class MyFcmService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        Com0PushRegistrar.handleNewToken(applicationContext, token)
    }
}
```

The registrar persists the last-registered token in `SharedPreferences`; same token + same contact id is a no-op so onNewToken can fire as often as the platform pleases.

## Retries

3 attempts, exponential backoff with full jitter, capped at 30s. Override via `Com0Config(maxRetries = 5)`.
