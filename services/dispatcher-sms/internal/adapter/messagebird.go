// MessageBird (Bird) SMS adapter.
//
// MessageBird's REST API is straightforward: AccessKey header auth +
// JSON body on POST /messages. Recipients is an array — we always pass
// a single number because the dispatcher's job-per-recipient pattern
// gives us per-message status tracking from the carrier webhook.
//
// MessageBird's strength is European coverage (DLR rate is consistently
// >97% in the EU vs Twilio's ~95%) so the LCR engine should prefer it
// for EU destinations.

package adapter

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"
)

type MessageBirdAdapter struct {
	accessKey string
	http      *http.Client
	endpoint  string
}

func NewMessageBird(accessKey string) *MessageBirdAdapter {
	return &MessageBirdAdapter{
		accessKey: accessKey,
		http:      &http.Client{Timeout: 15 * time.Second},
		endpoint:  "https://rest.messagebird.com/messages",
	}
}

func (a *MessageBirdAdapter) Name() string { return "messagebird" }
func (a *MessageBirdAdapter) MaxRPS() int  { return 80 }

// EU coverage is exceptional; US is fine but Twilio is usually cheaper
// for US-domestic A2P. The LCR engine reads this alongside cost cards.
func (a *MessageBirdAdapter) SupportsCountry(iso2 string) bool {
	return iso2 != "CN" && iso2 != "RU" // sanction list — operator-overridable
}

func (a *MessageBirdAdapter) Send(ctx context.Context, msg *SMSMessage) (*SendResult, error) {
	if msg.From == "" || msg.To == "" {
		return nil, errors.New("messagebird: from and to are required")
	}
	body := map[string]any{
		"originator":  msg.From,
		"recipients":  []string{msg.To},
		"body":        msg.Body,
		// Datacoding=auto picks GSM7 vs UCS2 by inspecting the body — saves
		// us the trouble of doing it client-side.
		"datacoding":  "auto",
		"reference":   msg.MessageID, // surfaces in DLR webhooks for correlation
	}
	if len(msg.MediaURLs) > 0 {
		body["mms"] = true
		body["mediaUrls"] = msg.MediaURLs
	}
	raw, _ := json.Marshal(body)
	req, _ := http.NewRequestWithContext(ctx, http.MethodPost, a.endpoint, bytes.NewReader(raw))
	req.Header.Set("Authorization", "AccessKey "+a.accessKey)
	req.Header.Set("Content-Type", "application/json")

	res, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	respBody, _ := io.ReadAll(res.Body)

	if res.StatusCode >= 400 {
		// 422 = unprocessable entity → typically bad recipient/originator → permanent
		if res.StatusCode == http.StatusUnprocessableEntity || res.StatusCode == http.StatusBadRequest {
			return nil, fmt.Errorf("%w: messagebird %d: %s", ErrPermanent,
				res.StatusCode, truncMB(string(respBody), 280))
		}
		return nil, fmt.Errorf("messagebird %d: %s", res.StatusCode, truncMB(string(respBody), 280))
	}

	var doc struct {
		ID         string `json:"id"`
		Recipients struct {
			Items []struct {
				Status    string `json:"status"`
				StatusCode int    `json:"statusErrorCode"`
			} `json:"items"`
		} `json:"recipients"`
	}
	if err := json.Unmarshal(respBody, &doc); err != nil {
		return nil, fmt.Errorf("messagebird parse: %w", err)
	}
	return &SendResult{
		ProviderMessageID: doc.ID,
		StatusCode:        res.StatusCode,
		RawResponse:       truncMB(string(respBody), 1024),
	}, nil
}

func (a *MessageBirdAdapter) IsTransient(err error) bool {
	if err == nil {
		return false
	}
	return !errors.Is(err, ErrPermanent)
}

func truncMB(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
