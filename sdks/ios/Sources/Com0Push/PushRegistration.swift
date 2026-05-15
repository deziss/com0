// Com0Push — APNs token registration helper.
//
// Why a separate target: the main Com0 module needs to compile on
// command-line tools and watchOS, which don't link UIKit/AppKit. The
// push helpers depend on UIApplication-class APIs and only make sense
// on iOS / iPadOS / macCatalyst, so we put them behind their own
// import.
//
// Usage from your AppDelegate:
//
//     import Com0
//     import Com0Push
//
//     func application(_:didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
//         Com0PushRegistrar.shared.handleAPNsToken(token, contactID: user.id)
//     }

#if canImport(UIKit) && !os(watchOS)
import Foundation
import UIKit
import Com0

@MainActor
public final class Com0PushRegistrar {
    public static let shared = Com0PushRegistrar()
    private init() {}

    private var client: Com0Client?

    public func configure(_ client: Com0Client) {
        self.client = client
    }

    /// Convert APNs binary token to hex and register against the project.
    /// Idempotent — re-uploading the same token + contact is a no-op.
    public func handleAPNsToken(_ token: Data, contactID: String) {
        guard let client else {
            assertionFailure("Com0PushRegistrar.configure() must be called before handleAPNsToken")
            return
        }
        let hex = token.map { String(format: "%02x", $0) }.joined()
        Task.detached(priority: .utility) {
            do {
                try await client.registerDevice(
                    contactID: contactID,
                    token: hex,
                    transport: "apns",
                    bundleID: Bundle.main.bundleIdentifier ?? "unknown"
                )
            } catch {
                // Don't crash the app for a registration miss; the push
                // dispatcher will silently skip the user's device until
                // a successful registration arrives.
                #if DEBUG
                print("Com0PushRegistrar: \(error)")
                #endif
            }
        }
    }

    /// Manually request push authorization with a sensible default scope.
    public func requestAuthorization(options: UNAuthorizationOptions = [.alert, .sound, .badge]) async {
        do {
            _ = try await UNUserNotificationCenter.current().requestAuthorization(options: options)
            await MainActor.run {
                UIApplication.shared.registerForRemoteNotifications()
            }
        } catch {
            #if DEBUG
            print("Com0PushRegistrar: authorization failed \(error)")
            #endif
        }
    }
}

// MARK: - Client extension (lives in Com0 but documented here)

extension Com0Client {
    public func registerDevice(
        contactID: String,
        token: String,
        transport: String,
        bundleID: String
    ) async throws {
        let _: EmptyResponse = try await registerDeviceInner(
            contactID: contactID,
            token: token,
            transport: transport,
            bundleID: bundleID
        )
    }
}

private struct EmptyResponse: Decodable {}

import UserNotifications
#endif
