# Com0 iOS SDK

Swift package for sending messages, handling OTP verification, and registering APNs tokens against the Com0 control plane.

## Install

Add to your `Package.swift`:

```swift
.package(url: "https://github.com/com0/com0-ios.git", from: "0.1.0")
```

Then depend on `Com0` in your app target, and `Com0Push` for the APNs helpers.

## Quickstart

```swift
import Com0

let client = Com0Client(config: .init(
    apiKey: ProcessInfo.processInfo.environment["COM0_API_KEY"]!,
    tenantID: "ten_abc",
    projectID: "proj_xyz"
))

let sent = try await client.send(.sms(to: "+15555550123", text: "Hello"))
print(sent.id, sent.status)
```

## OTP

```swift
_ = try await client.startOTP(channel: .sms, identifier: "+15555550123")
let result = try await client.checkOTP(identifier: "+15555550123", code: "123456")
print(result.status)
```

## Push registration

```swift
import Com0
import Com0Push

// In AppDelegate or App init:
Com0PushRegistrar.shared.configure(client)

func application(_: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
    Com0PushRegistrar.shared.handleAPNsToken(token, contactID: currentUser.id)
}
```

## Retries

The client retries 5xx + 429 with exponential backoff and full jitter, honouring `Retry-After`. Default: 3 attempts. Override via `Com0Config(maxRetries:)`.
