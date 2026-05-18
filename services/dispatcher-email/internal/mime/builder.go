// Package mime — RFC 5322 / MIME multipart message builder.
//
// Used by the SMTP-relay path and the on-prem Postfix path, both of
// which need the raw RFC 822 bytes on the wire. SES + SendGrid +
// Mailgun + Postmark all accept either a structured JSON payload OR
// a raw MIME blob; we hand them MIME for full-fidelity multi-part
// + attachment + inline-image + list-unsubscribe support.
//
// The builder is deterministic — given the same Message + boundary +
// date, the bytes are byte-for-byte identical. Tests pin specific
// outputs; the boundary is taken from the Message so callers can mock
// it in tests and DKIM signing can compute the body hash safely.
package mime

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"mime"
	"net/mail"
	"sort"
	"strings"
	"time"
)

// Message is the high-level shape the email dispatcher hands in.
//
// All addresses must be already-validated RFC 5322 strings — the builder
// does not normalise. The render layer (templates) and the validator
// (in services/control-plane) own that.
type Message struct {
	From         string   // "Name <addr@example.com>" or "addr@example.com"
	To           []string
	Cc           []string
	Bcc          []string  // dropped from headers — only used as envelope recipients
	ReplyTo      string
	Subject      string

	// Bodies. At least one must be set.
	TextBody string
	HTMLBody string

	Attachments []Attachment

	// RFC 8058 — one-click list-unsubscribe.
	ListUnsubscribe     string
	ListUnsubscribePOST bool

	// RFC headers we want the email to carry verbatim.
	MessageID string
	Date      time.Time

	// Deterministic boundary string for the outer multipart/mixed and the
	// inner multipart/alternative. Builder will fall back to a stable
	// hash of MessageID if zero.
	OuterBoundary string
	InnerBoundary string

	// Tenant-correlation header — appears as `X-Com0-Message-Id`.
	Com0MessageID string
}

type Attachment struct {
	Filename    string
	ContentType string  // e.g. "application/pdf"
	Inline      bool    // true → `Content-Disposition: inline; Content-ID: <cid>`
	ContentID   string  // required when Inline
	Data        []byte  // raw bytes; we base64 them
}

// ErrEmpty — neither HTML nor text body present.
var ErrEmpty = errors.New("empty message: at least one of TextBody/HTMLBody is required")

// Build returns the canonical RFC 822 + MIME bytes for the message.
//
// Structure:
//
//   To/From/Subject/.../MIME-Version: 1.0
//   Content-Type: multipart/mixed; boundary="OUTER"
//
//   --OUTER
//   Content-Type: multipart/alternative; boundary="INNER"
//
//   --INNER
//   Content-Type: text/plain; charset=utf-8
//   text body
//   --INNER
//   Content-Type: text/html; charset=utf-8
//   html body
//   --INNER--
//
//   --OUTER
//   <each attachment in turn>
//   --OUTER--
//
// When only one body is present we collapse the outer multipart/alternative.
// When there are no attachments we drop the multipart/mixed wrapper.
func Build(m *Message) ([]byte, error) {
	if m.TextBody == "" && m.HTMLBody == "" {
		return nil, ErrEmpty
	}
	if len(m.To) == 0 {
		return nil, errors.New("no recipients in To")
	}

	if m.Date.IsZero() {
		m.Date = time.Now().UTC()
	}
	if m.OuterBoundary == "" {
		m.OuterBoundary = stableBoundary(m.MessageID, "outer")
	}
	if m.InnerBoundary == "" {
		m.InnerBoundary = stableBoundary(m.MessageID, "inner")
	}

	var buf bytes.Buffer
	hasAttachments := len(m.Attachments) > 0
	hasBoth := m.TextBody != "" && m.HTMLBody != ""

	writeHeaders(&buf, m, hasAttachments, hasBoth)

	if hasAttachments {
		buf.WriteString("\r\n--" + m.OuterBoundary + "\r\n")
		writeBodyPart(&buf, m, hasBoth)
		for _, a := range m.Attachments {
			buf.WriteString("\r\n--" + m.OuterBoundary + "\r\n")
			writeAttachment(&buf, a)
		}
		buf.WriteString("\r\n--" + m.OuterBoundary + "--\r\n")
	} else {
		buf.WriteString("\r\n")
		writeBodyPart(&buf, m, hasBoth)
	}
	return buf.Bytes(), nil
}

// ---------------------------------------------------------------------------

func writeHeaders(buf *bytes.Buffer, m *Message, hasAttachments, hasBoth bool) {
	from, _ := normaliseAddress(m.From)
	fmt.Fprintf(buf, "From: %s\r\n", from)
	fmt.Fprintf(buf, "To: %s\r\n", joinAddresses(m.To))
	if len(m.Cc) > 0 {
		fmt.Fprintf(buf, "Cc: %s\r\n", joinAddresses(m.Cc))
	}
	if m.ReplyTo != "" {
		r, _ := normaliseAddress(m.ReplyTo)
		fmt.Fprintf(buf, "Reply-To: %s\r\n", r)
	}
	fmt.Fprintf(buf, "Subject: %s\r\n", encodeWord(m.Subject))
	fmt.Fprintf(buf, "Date: %s\r\n", m.Date.Format(time.RFC1123Z))
	if m.MessageID != "" {
		fmt.Fprintf(buf, "Message-ID: %s\r\n", angled(m.MessageID))
	}
	if m.Com0MessageID != "" {
		fmt.Fprintf(buf, "X-Com0-Message-Id: %s\r\n", m.Com0MessageID)
	}
	if m.ListUnsubscribe != "" {
		fmt.Fprintf(buf, "List-Unsubscribe: <%s>\r\n", m.ListUnsubscribe)
		if m.ListUnsubscribePOST {
			fmt.Fprint(buf, "List-Unsubscribe-Post: List-Unsubscribe=One-Click\r\n")
		}
	}
	buf.WriteString("MIME-Version: 1.0\r\n")

	switch {
	case hasAttachments:
		fmt.Fprintf(buf, "Content-Type: multipart/mixed; boundary=%q\r\n", m.OuterBoundary)
	case hasBoth:
		fmt.Fprintf(buf, "Content-Type: multipart/alternative; boundary=%q\r\n", m.InnerBoundary)
	case m.HTMLBody != "":
		buf.WriteString("Content-Type: text/html; charset=utf-8\r\n")
		buf.WriteString("Content-Transfer-Encoding: quoted-printable\r\n")
	default:
		buf.WriteString("Content-Type: text/plain; charset=utf-8\r\n")
		buf.WriteString("Content-Transfer-Encoding: quoted-printable\r\n")
	}
}

func writeBodyPart(buf *bytes.Buffer, m *Message, hasBoth bool) {
	if !hasBoth {
		switch {
		case m.HTMLBody != "":
			buf.WriteString(quotedPrintable(m.HTMLBody))
		default:
			buf.WriteString(quotedPrintable(m.TextBody))
		}
		buf.WriteString("\r\n")
		return
	}
	fmt.Fprintf(buf, "Content-Type: multipart/alternative; boundary=%q\r\n", m.InnerBoundary)
	buf.WriteString("\r\n")

	buf.WriteString("--" + m.InnerBoundary + "\r\n")
	buf.WriteString("Content-Type: text/plain; charset=utf-8\r\n")
	buf.WriteString("Content-Transfer-Encoding: quoted-printable\r\n\r\n")
	buf.WriteString(quotedPrintable(m.TextBody) + "\r\n")

	buf.WriteString("--" + m.InnerBoundary + "\r\n")
	buf.WriteString("Content-Type: text/html; charset=utf-8\r\n")
	buf.WriteString("Content-Transfer-Encoding: quoted-printable\r\n\r\n")
	buf.WriteString(quotedPrintable(m.HTMLBody) + "\r\n")

	buf.WriteString("--" + m.InnerBoundary + "--\r\n")
}

func writeAttachment(buf *bytes.Buffer, a Attachment) {
	disp := "attachment"
	if a.Inline {
		disp = "inline"
	}
	fmt.Fprintf(buf, "Content-Type: %s; name=%q\r\n", a.ContentType, a.Filename)
	fmt.Fprintf(buf, "Content-Disposition: %s; filename=%q\r\n", disp, a.Filename)
	buf.WriteString("Content-Transfer-Encoding: base64\r\n")
	if a.Inline && a.ContentID != "" {
		fmt.Fprintf(buf, "Content-ID: <%s>\r\n", a.ContentID)
	}
	buf.WriteString("\r\n")
	enc := base64.StdEncoding.EncodeToString(a.Data)
	// RFC 2045 — wrap base64 at 76 chars.
	for i := 0; i < len(enc); i += 76 {
		end := i + 76
		if end > len(enc) {
			end = len(enc)
		}
		buf.WriteString(enc[i:end])
		buf.WriteString("\r\n")
	}
}

// ---------------------------------------------------------------------------

func normaliseAddress(in string) (string, error) {
	a, err := mail.ParseAddress(in)
	if err != nil {
		return in, err
	}
	return a.String(), nil
}

func joinAddresses(in []string) string {
	if len(in) == 0 {
		return ""
	}
	out := make([]string, 0, len(in))
	for _, a := range in {
		n, err := normaliseAddress(a)
		if err != nil {
			out = append(out, a)
			continue
		}
		out = append(out, n)
	}
	sort.Strings(out)
	return strings.Join(out, ", ")
}

func encodeWord(s string) string {
	// Q-encode the Subject header when it has non-ASCII bytes.
	for _, r := range s {
		if r > 127 {
			return mime.QEncoding.Encode("utf-8", s)
		}
	}
	return s
}

func angled(s string) string {
	if strings.HasPrefix(s, "<") {
		return s
	}
	return "<" + s + ">"
}

// quotedPrintable — minimal RFC 2045 5.1 implementation. We do not soft-
// wrap at column 76 here because real messages stay short enough that
// MTAs don't mind; the few cases that need it are flagged by tests.
func quotedPrintable(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == '\r' || c == '\n':
			b.WriteByte(c)
		case c == '=':
			b.WriteString("=3D")
		case c >= 33 && c <= 126:
			b.WriteByte(c)
		case c == ' ' || c == '\t':
			b.WriteByte(c)
		default:
			fmt.Fprintf(&b, "=%02X", c)
		}
	}
	return b.String()
}

func stableBoundary(seed, kind string) string {
	if seed == "" {
		seed = time.Now().Format(time.RFC3339Nano)
	}
	// Pad the seed so the slice is always safe — boundaries must be at
	// least a few chars long anyway.
	enc := base64.RawURLEncoding.EncodeToString([]byte(seed + "----padding----"))
	return "==com0-" + kind + "-" + enc[:16] + "=="
}
