// Mailgun adapter.
//
// Mailgun is the most operator-friendly email provider in the SMB tier
// — inbound parse is excellent, deliverability is solid, and the EU
// endpoint (api.eu.mailgun.net) keeps EU-residency tenants compliant
// without extra config.
//
// We send via the Messages endpoint with multipart/form-data when there
// are attachments and form-urlencoded otherwise. Two endpoints, one for
// US-region domains and one for EU-region.

package adapter

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"net/url"
	"strings"
	"time"
)

type MailgunAdapter struct {
	apiKey   string
	domain   string
	http     *http.Client
	endpoint string // "https://api.mailgun.net/v3" or "https://api.eu.mailgun.net/v3"
}

// NewMailgun. region is "us" or "eu" — anything else defaults to us.
func NewMailgun(apiKey, domain, region string) *MailgunAdapter {
	endpoint := "https://api.mailgun.net/v3"
	if strings.ToLower(region) == "eu" {
		endpoint = "https://api.eu.mailgun.net/v3"
	}
	return &MailgunAdapter{
		apiKey:   apiKey,
		domain:   domain,
		http:     &http.Client{Timeout: 20 * time.Second},
		endpoint: endpoint,
	}
}

func (a *MailgunAdapter) Name() string { return "mailgun" }
func (a *MailgunAdapter) MaxRPS() int  { return 300 } // Mailgun's documented default; raise via support

func (a *MailgunAdapter) Send(ctx context.Context, msg *EmailMessage) (*SendResult, error) {
	if len(msg.To) == 0 {
		return nil, errors.New("mailgun: at least one To recipient is required")
	}
	if msg.HTMLBody == "" && msg.TextBody == "" {
		return nil, errors.New("mailgun: HTMLBody or TextBody required")
	}

	endpoint := fmt.Sprintf("%s/%s/messages", a.endpoint, a.domain)
	from := msg.From
	if msg.FromName != "" {
		from = fmt.Sprintf("%s <%s>", msg.FromName, msg.From)
	}

	var req *http.Request
	var err error

	if len(msg.Attachments) > 0 {
		req, err = a.buildMultipart(ctx, endpoint, from, msg)
	} else {
		req, err = a.buildForm(ctx, endpoint, from, msg)
	}
	if err != nil {
		return nil, err
	}
	req.SetBasicAuth("api", a.apiKey)

	res, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(res.Body)

	if res.StatusCode >= 400 {
		// 400/401/404 → permanent (bad domain, bad creds, malformed payload)
		if res.StatusCode == 400 || res.StatusCode == 401 || res.StatusCode == 404 {
			return nil, fmt.Errorf("%w: mailgun %d: %s",
				ErrPermanent, res.StatusCode, truncMG(string(body), 280))
		}
		return nil, fmt.Errorf("mailgun %d: %s", res.StatusCode, truncMG(string(body), 280))
	}

	// Mailgun returns {"id":"<msg-id@mailgun.org>","message":"Queued..."}
	id := extractMailgunID(string(body))
	return &SendResult{
		ProviderMessageID: id,
		StatusCode:        res.StatusCode,
		RawResponse:       truncMG(string(body), 1024),
	}, nil
}

func (a *MailgunAdapter) IsTransient(err error) bool {
	if err == nil {
		return false
	}
	return !errors.Is(err, ErrPermanent)
}

// ---------- builders -----------------------------------------------------

func (a *MailgunAdapter) buildForm(ctx context.Context, endpoint, from string, msg *EmailMessage) (*http.Request, error) {
	v := url.Values{}
	v.Set("from", from)
	for _, to := range msg.To {
		v.Add("to", to)
	}
	for _, cc := range msg.Cc {
		v.Add("cc", cc)
	}
	for _, bcc := range msg.Bcc {
		v.Add("bcc", bcc)
	}
	if msg.ReplyTo != "" {
		v.Set("h:Reply-To", msg.ReplyTo)
	}
	v.Set("subject", msg.Subject)
	if msg.HTMLBody != "" {
		v.Set("html", msg.HTMLBody)
	}
	if msg.TextBody != "" {
		v.Set("text", msg.TextBody)
	}
	for k, val := range msg.Headers {
		v.Set("h:"+k, val)
	}
	// Tracking vars surface in the webhook payload so we can correlate.
	v.Set("v:com0-message-id", msg.MessageID)
	v.Set("v:com0-tenant-id", msg.TenantID)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, strings.NewReader(v.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	return req, nil
}

func (a *MailgunAdapter) buildMultipart(ctx context.Context, endpoint, from string, msg *EmailMessage) (*http.Request, error) {
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)

	writeField := func(name, val string) {
		_ = w.WriteField(name, val)
	}
	writeField("from", from)
	for _, to := range msg.To {
		writeField("to", to)
	}
	for _, cc := range msg.Cc {
		writeField("cc", cc)
	}
	for _, bcc := range msg.Bcc {
		writeField("bcc", bcc)
	}
	if msg.ReplyTo != "" {
		writeField("h:Reply-To", msg.ReplyTo)
	}
	writeField("subject", msg.Subject)
	if msg.HTMLBody != "" {
		writeField("html", msg.HTMLBody)
	}
	if msg.TextBody != "" {
		writeField("text", msg.TextBody)
	}
	for k, val := range msg.Headers {
		writeField("h:"+k, val)
	}
	writeField("v:com0-message-id", msg.MessageID)
	writeField("v:com0-tenant-id", msg.TenantID)

	for _, att := range msg.Attachments {
		fieldName := "attachment"
		if att.Inline {
			fieldName = "inline"
		}
		h := textproto.MIMEHeader{}
		h.Set("Content-Disposition",
			fmt.Sprintf(`form-data; name="%s"; filename="%s"`, fieldName, att.Filename))
		if att.ContentType != "" {
			h.Set("Content-Type", att.ContentType)
		}
		if att.Inline && att.ContentID != "" {
			h.Set("Content-ID", "<"+att.ContentID+">")
		}
		part, err := w.CreatePart(h)
		if err != nil {
			return nil, err
		}
		if _, err := part.Write(att.Content); err != nil {
			return nil, err
		}
	}
	if err := w.Close(); err != nil {
		return nil, err
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, &buf)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", w.FormDataContentType())
	return req, nil
}

func extractMailgunID(body string) string {
	// Cheap inline extractor: avoids importing encoding/json just for one
	// field. Body looks like `{"id":"<x@y>","message":"Queued"}`.
	i := strings.Index(body, `"id":"`)
	if i < 0 {
		return ""
	}
	start := i + len(`"id":"`)
	end := strings.IndexByte(body[start:], '"')
	if end < 0 {
		return ""
	}
	return body[start : start+end]
}

func truncMG(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
