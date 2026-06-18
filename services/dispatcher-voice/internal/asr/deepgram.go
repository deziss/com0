package asr

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"time"
)

// DeepgramTranscriber uses the Deepgram Nova-2 model for pre-recorded audio.
// https://developers.deepgram.com/reference/pre-recorded
//
// For live streaming, DeepgramTranscriber returns a signed WebSocket URL via
// TranscribeStream() which the AI voice bridge in the control plane uses.
type DeepgramTranscriber struct {
	apiKey string
	model  string // "nova-2" (default), "nova", "enhanced", "base"
	http   *http.Client
}

type DeepgramConfig struct {
	APIKey string
	// Model selects the transcription model. Default: "nova-2".
	Model string
}

func NewDeepgram(cfg DeepgramConfig) *DeepgramTranscriber {
	model := cfg.Model
	if model == "" {
		model = "nova-2"
	}
	return &DeepgramTranscriber{
		apiKey: cfg.APIKey,
		model:  model,
		http:   &http.Client{Timeout: 60 * time.Second},
	}
}

func (d *DeepgramTranscriber) Name() string { return "deepgram" }

func (d *DeepgramTranscriber) Transcribe(ctx context.Context, audioURL string) (string, error) {
	// POST with URL in body — Deepgram fetches the recording itself.
	body := map[string]string{"url": audioURL}
	buf, err := json.Marshal(body)
	if err != nil {
		return "", err
	}
	url := fmt.Sprintf(
		"https://api.deepgram.com/v1/listen?model=%s&smart_format=true&punctuate=true&language=en",
		d.model)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(buf))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Token "+d.apiKey)

	resp, err := d.http.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(resp.Body)

	if resp.StatusCode >= 400 {
		return "", fmt.Errorf("deepgram %d: %s", resp.StatusCode, string(respBody))
	}

	var parsed struct {
		Results struct {
			Channels []struct {
				Alternatives []struct {
					Transcript string `json:"transcript"`
				} `json:"alternatives"`
			} `json:"channels"`
		} `json:"results"`
	}
	if err := json.Unmarshal(respBody, &parsed); err != nil {
		return "", fmt.Errorf("deepgram parse: %w", err)
	}
	if len(parsed.Results.Channels) == 0 ||
		len(parsed.Results.Channels[0].Alternatives) == 0 {
		return "", nil
	}
	return parsed.Results.Channels[0].Alternatives[0].Transcript, nil
}

// TranscribeStream returns a Deepgram streaming WebSocket endpoint URL.
// The AI voice bridge opens this WebSocket and pipes raw PCM audio to it,
// reading JSON transcription events back in real time.
func (d *DeepgramTranscriber) TranscribeStream(_ context.Context) (string, error) {
	url := fmt.Sprintf(
		"wss://api.deepgram.com/v1/listen?model=%s&encoding=linear16&sample_rate=8000&channels=1&punctuate=true",
		d.model)
	// The Authorization header can't go on a WebSocket URL — it's sent during
	// the handshake. Return the URL + signal to caller to set the header.
	// Convention: prefix with "deepgram-ws:" so the bridge adds the auth header.
	return "deepgram-ws:Token " + d.apiKey + "@" + url, nil
}
