// Com0 iOS — top-level client + auth + transport.
//
// The client is intentionally a thin wrapper around URLSession with
// retry, idempotency, and structured error handling. We don't reach
// for AsyncHTTPClient or Alamofire — URLSession is on every Apple
// platform we target and the per-request cost is fine for a chat /
// transactional message workload.
//
// Threading: every public method is `async` and safe to call from any
// task context. We don't reuse a single URLSessionTask serialiser, so
// concurrent calls are fine.

import Foundation

public struct Com0Config: Sendable {
    public var apiKey: String
    public var baseURL: URL
    public var tenantID: String
    public var projectID: String
    public var maxRetries: Int
    public var timeout: TimeInterval

    public init(
        apiKey: String,
        tenantID: String,
        projectID: String,
        baseURL: URL = URL(string: "https://api.com0.dev")!,
        maxRetries: Int = 3,
        timeout: TimeInterval = 30
    ) {
        self.apiKey = apiKey
        self.tenantID = tenantID
        self.projectID = projectID
        self.baseURL = baseURL
        self.maxRetries = maxRetries
        self.timeout = timeout
    }
}

public struct Com0Error: Error, CustomStringConvertible, Sendable {
    public let status: Int
    public let code: String?
    public let message: String
    public let requestID: String?

    public var description: String {
        "Com0Error \(status) \(code ?? "-"): \(message)"
    }
}

public actor Com0Client {
    public let config: Com0Config
    private let session: URLSession

    public init(config: Com0Config, session: URLSession = .shared) {
        self.config = config
        self.session = session
    }

    // ---------- Send -------------------------------------------------------

    @discardableResult
    public func send(_ message: SendMessage, idempotencyKey: String? = nil) async throws -> SentMessage {
        try await request(
            method: "POST",
            path: "/v1/tenants/\(config.tenantID)/projects/\(config.projectID)/messages",
            body: message,
            idempotencyKey: idempotencyKey ?? UUID().uuidString
        )
    }

    public func get(messageID: String) async throws -> SentMessage {
        try await request(
            method: "GET",
            path: "/v1/tenants/\(config.tenantID)/projects/\(config.projectID)/messages/\(messageID)"
        )
    }

    // ---------- Verify -----------------------------------------------------

    public func startOTP(channel: VerifyChannel, identifier: String) async throws -> VerifyStart {
        try await request(
            method: "POST",
            path: "/v1/tenants/\(config.tenantID)/projects/\(config.projectID)/verify/otp/start",
            body: ["channel": channel.rawValue, "identifier": identifier] as [String: String]
        )
    }

    public func checkOTP(identifier: String, code: String) async throws -> VerifyCheck {
        try await request(
            method: "POST",
            path: "/v1/tenants/\(config.tenantID)/projects/\(config.projectID)/verify/otp/check",
            body: ["identifier": identifier, "code": code]
        )
    }

    // ---------- Transport --------------------------------------------------

    private func request<R: Decodable, B: Encodable>(
        method: String,
        path: String,
        body: B?,
        idempotencyKey: String? = nil
    ) async throws -> R {
        var url = config.baseURL
        url.append(path: path)
        var req = URLRequest(url: url, timeoutInterval: config.timeout)
        req.httpMethod = method
        req.setValue("Bearer \(config.apiKey)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("com0-ios/0.1.0", forHTTPHeaderField: "User-Agent")
        if let key = idempotencyKey {
            req.setValue(key, forHTTPHeaderField: "Idempotency-Key")
        }
        if let body {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try Self.encoder.encode(body)
        }
        return try await execute(req)
    }

    private func request<R: Decodable>(method: String, path: String) async throws -> R {
        try await request(method: method, path: path, body: Optional<EmptyBody>.none)
    }

    private struct EmptyBody: Encodable {}

    private func execute<R: Decodable>(_ req: URLRequest) async throws -> R {
        var attempt = 0
        var lastError: Error?
        while attempt <= config.maxRetries {
            do {
                let (data, response) = try await session.data(for: req)
                guard let http = response as? HTTPURLResponse else {
                    throw Com0Error(status: -1, code: nil, message: "non-HTTP response", requestID: nil)
                }
                if (200..<300).contains(http.statusCode) {
                    return try Self.decoder.decode(R.self, from: data)
                }
                if (500..<600).contains(http.statusCode) || http.statusCode == 429 {
                    // Retryable. Honour Retry-After if present.
                    if attempt < config.maxRetries {
                        let backoff = backoffSeconds(for: attempt, response: http)
                        try await Task.sleep(nanoseconds: UInt64(backoff * 1_000_000_000))
                        attempt += 1
                        continue
                    }
                }
                let parsed = try? Self.decoder.decode(ApiError.self, from: data)
                throw Com0Error(
                    status: http.statusCode,
                    code: parsed?.code,
                    message: parsed?.message ?? String(data: data, encoding: .utf8) ?? "<unparseable>",
                    requestID: http.value(forHTTPHeaderField: "X-Request-ID")
                )
            } catch {
                lastError = error
                if attempt < config.maxRetries && error is URLError {
                    let backoff = backoffSeconds(for: attempt, response: nil)
                    try await Task.sleep(nanoseconds: UInt64(backoff * 1_000_000_000))
                    attempt += 1
                    continue
                }
                throw error
            }
        }
        throw lastError ?? Com0Error(status: -1, code: "exhausted", message: "retries exhausted", requestID: nil)
    }

    private func backoffSeconds(for attempt: Int, response: HTTPURLResponse?) -> Double {
        if let retryAfter = response?.value(forHTTPHeaderField: "Retry-After"),
           let seconds = Double(retryAfter) {
            return min(seconds, 60)
        }
        let base = pow(2.0, Double(attempt)) * 0.25
        let jitter = Double.random(in: 0..<base)
        return min(base + jitter, 30)
    }

    private struct ApiError: Decodable {
        let code: String?
        let message: String
    }

    static let encoder: JSONEncoder = {
        let e = JSONEncoder()
        e.keyEncodingStrategy = .convertToSnakeCase
        e.dateEncodingStrategy = .iso8601
        return e
    }()
    static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.keyDecodingStrategy = .convertFromSnakeCase
        d.dateDecodingStrategy = .iso8601
        return d
    }()
}
