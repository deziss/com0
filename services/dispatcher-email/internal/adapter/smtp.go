package adapter

import (
	"bytes"
	"context"
	"crypto/tls"
	"fmt"
	"mime"
	"mime/multipart"
	"mime/quotedprintable"
	"net"
	"net/smtp"
	"strings"
	"time"
)

// SMTPAdapter delivers email via any standard SMTP relay (TLS + STARTTLS).
// Works for hosted relays (AWS WorkMail, GCP SMTP relay, Office 365) and
// self-hosted Postfix.
type SMTPAdapter struct {
	name     string
	host     string
	port     int
	username string
	password string
	// UseTLS: use implicit TLS on port 465 (smtps). Otherwise STARTTLS on 587.
	useTLS bool
}

type SMTPConfig struct {
	// DisplayName is shown in Name(). Defaults to "smtp".
	DisplayName string
	Host        string
	Port        int
	Username    string
	Password    string
	// UseTLS forces implicit TLS (port 465). Default: STARTTLS (port 587).
	UseTLS bool
}

func NewSMTP(cfg SMTPConfig) *SMTPAdapter {
	name := cfg.DisplayName
	if name == "" {
		name = "smtp"
	}
	port := cfg.Port
	if port == 0 {
		if cfg.UseTLS {
			port = 465
		} else {
			port = 587
		}
	}
	return &SMTPAdapter{
		name:     name,
		host:     cfg.Host,
		port:     port,
		username: cfg.Username,
		password: cfg.Password,
		useTLS:   cfg.UseTLS,
	}
}

// NewPostfix creates an adapter for a local Postfix relay (no auth, no TLS,
// port 25 or 587 depending on whether mTLS is configured).
func NewPostfix(host string, port int) *SMTPAdapter {
	if port == 0 {
		port = 25
	}
	return &SMTPAdapter{name: "postfix", host: host, port: port}
}

func (a *SMTPAdapter) Name() string { return a.name }
func (a *SMTPAdapter) MaxRPS() int  { return 30 }

func (a *SMTPAdapter) Send(_ context.Context, msg *EmailMessage) (*SendResult, error) {
	raw, err := a.buildRaw(msg)
	if err != nil {
		return nil, err
	}
	addr := fmt.Sprintf("%s:%d", a.host, a.port)

	var sendErr error
	if a.useTLS {
		sendErr = a.sendTLS(addr, msg.From, msg.To, raw)
	} else if a.username != "" {
		auth := smtp.PlainAuth("", a.username, a.password, a.host)
		sendErr = smtp.SendMail(addr, auth, msg.From, allRecipients(msg), raw)
	} else {
		sendErr = smtp.SendMail(addr, nil, msg.From, allRecipients(msg), raw)
	}
	if sendErr != nil {
		return nil, sendErr
	}
	return &SendResult{ProviderMessageID: msg.MessageID, StatusCode: 250}, nil
}

func (a *SMTPAdapter) sendTLS(addr, from string, to []string, raw []byte) error {
	host, _, _ := net.SplitHostPort(addr)
	tlsCfg := &tls.Config{ServerName: host, MinVersion: tls.VersionTLS12}
	conn, err := tls.DialWithDialer(&net.Dialer{Timeout: 15 * time.Second}, "tcp", addr, tlsCfg)
	if err != nil {
		return err
	}
	client, err := smtp.NewClient(conn, host)
	if err != nil {
		return err
	}
	defer client.Close()
	if a.username != "" {
		auth := smtp.PlainAuth("", a.username, a.password, host)
		if err := client.Auth(auth); err != nil {
			return err
		}
	}
	if err := client.Mail(from); err != nil {
		return err
	}
	for _, r := range to {
		if err := client.Rcpt(r); err != nil {
			return err
		}
	}
	w, err := client.Data()
	if err != nil {
		return err
	}
	_, err = w.Write(raw)
	if err != nil {
		return err
	}
	return w.Close()
}

func (a *SMTPAdapter) IsTransient(err error) bool {
	return err != nil
}

func allRecipients(msg *EmailMessage) []string {
	all := make([]string, 0, len(msg.To)+len(msg.Cc)+len(msg.Bcc))
	all = append(all, msg.To...)
	all = append(all, msg.Cc...)
	all = append(all, msg.Bcc...)
	return all
}

func (a *SMTPAdapter) buildRaw(msg *EmailMessage) ([]byte, error) {
	var buf bytes.Buffer

	from := msg.From
	if msg.FromName != "" {
		from = mime.QEncoding.Encode("utf-8", msg.FromName) + " <" + msg.From + ">"
	}
	buf.WriteString("From: " + from + "\r\n")
	buf.WriteString("To: " + strings.Join(msg.To, ", ") + "\r\n")
	if len(msg.Cc) > 0 {
		buf.WriteString("Cc: " + strings.Join(msg.Cc, ", ") + "\r\n")
	}
	if msg.ReplyTo != "" {
		buf.WriteString("Reply-To: " + msg.ReplyTo + "\r\n")
	}
	buf.WriteString("Subject: " + mime.QEncoding.Encode("utf-8", msg.Subject) + "\r\n")
	buf.WriteString("MIME-Version: 1.0\r\n")
	for k, v := range msg.Headers {
		buf.WriteString(k + ": " + v + "\r\n")
	}
	buf.WriteString("X-Com0-Message-ID: " + msg.MessageID + "\r\n")

	mw := multipart.NewWriter(&buf)
	buf.WriteString("Content-Type: multipart/alternative; boundary=" + mw.Boundary() + "\r\n\r\n")

	if msg.TextBody != "" {
		part, _ := mw.CreatePart(map[string][]string{
			"Content-Type":              {"text/plain; charset=utf-8"},
			"Content-Transfer-Encoding": {"quoted-printable"},
		})
		qpw := quotedprintable.NewWriter(part)
		_, _ = qpw.Write([]byte(msg.TextBody))
		_ = qpw.Close()
	}
	if msg.HTMLBody != "" {
		part, _ := mw.CreatePart(map[string][]string{
			"Content-Type":              {"text/html; charset=utf-8"},
			"Content-Transfer-Encoding": {"quoted-printable"},
		})
		qpw := quotedprintable.NewWriter(part)
		_, _ = qpw.Write([]byte(msg.HTMLBody))
		_ = qpw.Close()
	}
	_ = mw.Close()
	return buf.Bytes(), nil
}
