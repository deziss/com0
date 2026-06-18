// Package asr provides a common interface for ASR (Automatic Speech Recognition)
// providers used by the IVR engine.
//
// In the IVR DSL the `recognize` step causes the engine to:
//   1. Record a short audio segment from the caller.
//   2. Send the recording to the ASR provider for transcription.
//   3. Resume the flow with the transcript bound to {{recognized_text}}.
//
// Providers implement the Transcriber interface; the Registry selects the active
// one at startup from config. The control plane's voice webhook handler calls
// Transcribe() after receiving a Twilio `<Record action="...">` callback.
package asr

import (
	"context"
	"errors"
	"fmt"
)

// Transcriber transcribes an audio recording to text.
type Transcriber interface {
	// Name returns the provider ID (e.g. "deepgram", "assemblyai").
	Name() string
	// Transcribe downloads and transcribes the audio at audioURL.
	// Returns the transcript string on success.
	Transcribe(ctx context.Context, audioURL string) (string, error)
	// TranscribeStream returns a streaming session URL or token for live
	// speech-to-text. Used by the AI agent voice bridge (§4.5 ai_agent step).
	// Returns ("", ErrStreamNotSupported) for providers that don't support it.
	TranscribeStream(ctx context.Context) (sessionURL string, err error)
}

var ErrStreamNotSupported = errors.New("streaming ASR not supported by this provider")

// Registry holds registered ASR transcribers.
type Registry struct {
	active     Transcriber
	transcribers map[string]Transcriber
}

func NewRegistry() *Registry {
	return &Registry{transcribers: make(map[string]Transcriber)}
}

func (r *Registry) Register(t Transcriber) {
	r.transcribers[t.Name()] = t
	if r.active == nil {
		r.active = t
	}
}

// SetActive selects which registered provider to use. Must be called after Register.
func (r *Registry) SetActive(name string) error {
	t, ok := r.transcribers[name]
	if !ok {
		return fmt.Errorf("asr provider %q not registered", name)
	}
	r.active = t
	return nil
}

// Active returns the active transcriber; nil if none registered.
func (r *Registry) Active() Transcriber { return r.active }

// Transcribe delegates to the active provider.
func (r *Registry) Transcribe(ctx context.Context, audioURL string) (string, error) {
	if r.active == nil {
		return "", errors.New("no ASR provider registered")
	}
	return r.active.Transcribe(ctx, audioURL)
}
