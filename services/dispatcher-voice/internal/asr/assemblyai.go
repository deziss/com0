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

// AssemblyAITranscriber uses the AssemblyAI async transcription API.
// https://www.assemblyai.com/docs/api-reference/transcripts
//
// AssemblyAI is submit-then-poll: POST to /v2/transcript to enqueue, then GET
// until status == "completed". For IVR post-call recordings (typically ≤60s)
// the turnaround is 15–30s. Live streaming is via a separate WebSocket endpoint.
type AssemblyAITranscriber struct {
	apiKey      string
	pollTimeout time.Duration
	http        *http.Client
}

type AssemblyAIConfig struct {
	APIKey string
	// PollTimeout caps how long Transcribe waits for completion. Default: 90s.
	PollTimeout time.Duration
}

func NewAssemblyAI(cfg AssemblyAIConfig) *AssemblyAITranscriber {
	timeout := cfg.PollTimeout
	if timeout == 0 {
		timeout = 90 * time.Second
	}
	return &AssemblyAITranscriber{
		apiKey:      cfg.APIKey,
		pollTimeout: timeout,
		http:        &http.Client{Timeout: 30 * time.Second},
	}
}

func (a *AssemblyAITranscriber) Name() string { return "assemblyai" }

func (a *AssemblyAITranscriber) Transcribe(ctx context.Context, audioURL string) (string, error) {
	// Step 1: submit.
	submitBody := map[string]any{
		"audio_url":       audioURL,
		"punctuate":       true,
		"format_text":     true,
		"language_code":   "en",
	}
	buf, err := json.Marshal(submitBody)
	if err != nil {
		return "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		"https://api.assemblyai.com/v2/transcript", bytes.NewReader(buf))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", a.apiKey)

	resp, err := a.http.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 {
		return "", fmt.Errorf("assemblyai submit %d: %s", resp.StatusCode, string(respBody))
	}

	var submitted struct {
		ID     string `json:"id"`
		Status string `json:"status"`
	}
	if err := json.Unmarshal(respBody, &submitted); err != nil {
		return "", fmt.Errorf("assemblyai submit parse: %w", err)
	}

	// Step 2: poll until completed or error.
	deadline := time.Now().Add(a.pollTimeout)
	for time.Now().Before(deadline) {
		select {
		case <-ctx.Done():
			return "", ctx.Err()
		case <-time.After(2 * time.Second):
		}

		getReq, err := http.NewRequestWithContext(ctx, http.MethodGet,
			"https://api.assemblyai.com/v2/transcript/"+submitted.ID, nil)
		if err != nil {
			return "", err
		}
		getReq.Header.Set("Authorization", a.apiKey)

		getResp, err := a.http.Do(getReq)
		if err != nil {
			continue // transient network error, retry
		}
		getBody, _ := io.ReadAll(getResp.Body)
		getResp.Body.Close()

		var result struct {
			Status string `json:"status"`
			Text   string `json:"text"`
			Error  string `json:"error"`
		}
		if err := json.Unmarshal(getBody, &result); err != nil {
			continue
		}
		switch result.Status {
		case "completed":
			return result.Text, nil
		case "error":
			return "", fmt.Errorf("assemblyai transcription error: %s", result.Error)
		}
		// status == "queued" or "processing" — keep polling
	}
	return "", fmt.Errorf("assemblyai: transcription timed out after %s", a.pollTimeout)
}

// TranscribeStream returns an AssemblyAI real-time streaming endpoint token URL.
// Caller opens this WebSocket and sends PCM 16kHz audio; receives partial
// transcript events ({"message_type":"PartialTranscript","text":"..."}).
func (a *AssemblyAITranscriber) TranscribeStream(ctx context.Context) (string, error) {
	// Acquire a temporary real-time token.
	req, err := http.NewRequestWithContext(ctx, http.MethodPost,
		"https://api.assemblyai.com/v2/realtime/token",
		bytes.NewReader([]byte(`{"expires_in":3600}`)))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", a.apiKey)

	resp, err := a.http.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	if resp.StatusCode >= 400 {
		return "", fmt.Errorf("assemblyai realtime token %d: %s", resp.StatusCode, string(body))
	}
	var tok struct {
		Token string `json:"token"`
	}
	if err := json.Unmarshal(body, &tok); err != nil {
		return "", fmt.Errorf("assemblyai token parse: %w", err)
	}
	url := fmt.Sprintf("wss://api.assemblyai.com/v2/realtime/ws?sample_rate=8000&token=%s", tok.Token)
	return url, nil
}
