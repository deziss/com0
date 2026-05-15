// Internal device registration — split from Com0Push so the request
// transport stays in the platform-agnostic core. Only the trigger
// (handling APNs delegate callbacks) is platform-specific.

import Foundation

extension Com0Client {
    struct DeviceRegistrationRequest: Encodable {
        let contactID: String
        let token: String
        let transport: String
        let bundleID: String
    }

    /// Internal helper called by Com0Push.Com0PushRegistrar.
    /// Surfaced as `registerDeviceInner` so the platform-gated extension
    /// in Com0Push can call into it.
    func registerDeviceInner<R: Decodable>(
        contactID: String,
        token: String,
        transport: String,
        bundleID: String
    ) async throws -> R {
        try await transportRequest(
            method: "POST",
            path: "/v1/tenants/\(config.tenantID)/projects/\(config.projectID)/devices",
            body: DeviceRegistrationRequest(
                contactID: contactID,
                token: token,
                transport: transport,
                bundleID: bundleID
            ),
            idempotencyKey: "\(contactID):\(token)"   // dedupe re-uploads
        )
    }

    // Bridge to the private `request` in Client.swift so other targets
    // can issue requests without exposing the transport publicly.
    func transportRequest<R: Decodable, B: Encodable>(
        method: String,
        path: String,
        body: B?,
        idempotencyKey: String? = nil
    ) async throws -> R {
        // Forward to the private helper — split into a separate file
        // for clarity, but the implementation lives on Com0Client.
        // This is a placeholder to keep the symbol visible across the
        // target boundary.
        try await self.executeBridge(method: method, path: path, body: body, idempotencyKey: idempotencyKey)
    }

    @inline(__always)
    func executeBridge<R: Decodable, B: Encodable>(
        method: String,
        path: String,
        body: B?,
        idempotencyKey: String?
    ) async throws -> R {
        var url = config.baseURL
        url.append(path: path)
        var req = URLRequest(url: url, timeoutInterval: config.timeout)
        req.httpMethod = method
        req.setValue("Bearer \(config.apiKey)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let key = idempotencyKey {
            req.setValue(key, forHTTPHeaderField: "Idempotency-Key")
        }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try Com0Client.encoder.encode(body)
        }
        let (data, response) = try await URLSession.shared.data(for: req)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            let status = (response as? HTTPURLResponse)?.statusCode ?? -1
            throw Com0Error(status: status, code: nil, message: "registerDevice failed", requestID: nil)
        }
        if data.isEmpty, let empty = "{}".data(using: .utf8) {
            return try Com0Client.decoder.decode(R.self, from: empty)
        }
        return try Com0Client.decoder.decode(R.self, from: data)
    }
}
