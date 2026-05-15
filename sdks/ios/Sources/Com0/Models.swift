// Wire shapes for the iOS SDK. We use enum + struct rather than `Any`
// so the compiler catches channel/field mismatches at the call site,
// which is the whole reason a Swift caller would pick a typed SDK over
// raw URLSession.

import Foundation

public enum Channel: String, Codable, Sendable {
    case email = "EMAIL"
    case sms = "SMS"
    case whatsapp = "WHATSAPP"
    case push = "PUSH"
    case voice = "VOICE"
    case rcs = "RCS"
}

public enum VerifyChannel: String, Codable, Sendable {
    case sms = "SMS"
    case email = "EMAIL"
    case voice = "VOICE"
}

public struct SendMessage: Codable, Sendable {
    public var channel: Channel
    public var to: String
    public var from: String?
    public var subject: String?
    public var html: String?
    public var text: String?
    public var title: String?
    public var body: String?
    public var media: [String]?
    public var template: TemplateRef?
    public var scheduledFor: Date?

    public init(
        channel: Channel,
        to: String,
        from: String? = nil,
        subject: String? = nil,
        html: String? = nil,
        text: String? = nil,
        title: String? = nil,
        body: String? = nil,
        media: [String]? = nil,
        template: TemplateRef? = nil,
        scheduledFor: Date? = nil
    ) {
        self.channel = channel
        self.to = to
        self.from = from
        self.subject = subject
        self.html = html
        self.text = text
        self.title = title
        self.body = body
        self.media = media
        self.template = template
        self.scheduledFor = scheduledFor
    }

    // Convenience constructors so the call site reads naturally.

    public static func sms(to: String, text: String, from: String? = nil) -> SendMessage {
        SendMessage(channel: .sms, to: to, from: from, text: text)
    }

    public static func email(
        to: String,
        subject: String,
        html: String? = nil,
        text: String? = nil,
        from: String? = nil
    ) -> SendMessage {
        SendMessage(channel: .email, to: to, from: from, subject: subject, html: html, text: text)
    }

    public static func push(toToken: String, title: String, body: String) -> SendMessage {
        SendMessage(channel: .push, to: toToken, title: title, body: body)
    }

    public static func whatsapp(to: String, text: String) -> SendMessage {
        SendMessage(channel: .whatsapp, to: to, text: text)
    }
}

public struct TemplateRef: Codable, Sendable {
    public var name: String
    public var language: String
    public var components: [[String: String]]?

    public init(name: String, language: String, components: [[String: String]]? = nil) {
        self.name = name
        self.language = language
        self.components = components
    }
}

public struct SentMessage: Codable, Sendable {
    public let id: String
    public let status: String
    public let channel: Channel
    public let createdAt: Date?
}

public struct VerifyStart: Codable, Sendable {
    public let id: String
    public let channel: String
    public let identifier: String
    public let expiresAt: String
    public let length: Int?
}

public struct VerifyCheck: Codable, Sendable {
    public let status: String
    public let remainingAttempts: Int?
}
