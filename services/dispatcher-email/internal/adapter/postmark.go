package adapter

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"
)

// PostmarkAdapter sends via the Postmark API.
// https://postmarkapp.com/developer/api/email-api
type PostmarkAdapter struct {
	serverToken string
	http        *http.Client
}

func NewPostmark(serverToken string) *PostmarkAdapter {
	return &PostmarkAdapter{
		serverToken: serverToken,
		http:        &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *PostmarkAdapter) Name() string  { return "postmark" }
func (a *PostmarkAdapter) MaxRPS() int   { return 50 }

func (a *PostmarkAdapter) Send(ctx context.Context, msg *EmailMessage) (*SendResult, error) {
	to := ""
	if len(msg.To) > 0 {
		to = msg.To[0]
		for _, r := range msg.To[1:] {
			to += "," + r
		}
	}
	cc := ""
	for i, r := range msg.Cc {
		if i > 0 {
			cc += ","
		}
		cc += r
	}

	type pmAttachment struct {
		Name        string `json:"Name"`
		Content     string `json:"Content"` // base64
		ContentType string `json:"ContentType"`
		ContentID   string `json:"ContentID,omitempty"`
	}
	type pmBody struct {
		From          string            `json:"From"`
		To            string            `json:"To"`
		Cc            string            `json:"Cc,omitempty"`
		Subject       string            `json:"Subject"`
		HtmlBody      string            `json:"HtmlBody,omitempty"`
		TextBody      string            `json:"TextBody,omitempty"`
		ReplyTo       string            `json:"ReplyTo,omitempty"`
		MessageStream string            `json:"MessageStream"`
		Headers       []map[string]string `json:"Headers,omitempty"`
		Metadata      map[string]string `json:"Metadata,omitempty"`
	}

	fromFull := msg.From
	if msg.FromName != "" {
		fromFull = fmt.Sprintf(`"%s" <%s>`, msg.FromName, msg.From)
	}

	b := pmBody{
		From:          fromFull,
		To:            to,
		Cc:            cc,
		Subject:       msg.Subject,
		HtmlBody:      msg.HTMLBody,
		TextBody:      msg.TextBody,
		ReplyTo:       msg.ReplyTo,
		MessageStream: "outbound",
		Metadata: map[string]string{
			"com0_message_id": msg.MessageID,
			"com0_tenant_id":  msg.TenantID,
		},
	}
	for k, v := range msg.Headers {
		b.Headers = append(b.Headers, map[string]string{"Name": k, "Value": v})
	}

	buf, err := json.Marshal(b)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		"https://api.postmarkapp.com/email", bytes.NewReader(buf))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Postmark-Server-Token", a.serverToken)

	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)

	if resp.StatusCode >= 400 {
		if resp.StatusCode < 500 {
			return nil, fmt.Errorf("%w: postmark %d: %s", ErrPermanent, resp.StatusCode, string(body))
		}
		return nil, fmt.Errorf("postmark %d: %s", resp.StatusCode, string(body))
	}
	var parsed struct {
		MessageID string `json:"MessageID"`
	}
	_ = json.Unmarshal(body, &parsed)
	return &SendResult{ProviderMessageID: parsed.MessageID, StatusCode: resp.StatusCode, RawResponse: string(body)}, nil
}

func (a *PostmarkAdapter) IsTransient(err error) bool {
	return err != nil && !isPermanentEmail(err)
}

func isPermanentEmail(err error) bool {
	if err == nil {
		return false
	}
	for e := err; e != nil; {
		if e == ErrPermanent {
			return true
		}
		u, ok := e.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		e = u.Unwrap()
	}
	return false
}
