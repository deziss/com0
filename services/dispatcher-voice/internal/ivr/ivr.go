// Package ivr is a tiny IVR JSON DSL → TwiML compiler.
//
// We deliberately don't ship the full Twilio Studio surface — that path is
// closed and proprietary. Instead a compact JSON shape covers the 80% of
// programmable voice we see in practice (greet, gather DTMF, branch, dial
// queue, transfer, record, hand off to AI). Flows are stored as
// `templates.variantsJson.VOICE` and rendered to TwiML on every Twilio
// fetch — no per-call state needed in this service.
//
// Adding a new step is one switch case in compile() + one option in the
// dashboard editor. The shape is intentionally not Twilio-specific so a
// Vonage / Telnyx adapter can compile the same DSL into NCCO / texml later.
//
// Variable substitution uses {{var}} placeholders against the call params
// (`from`, `to`, `callSid`, …) plus any context the caller passes through.
package ivr

import (
	"encoding/xml"
	"fmt"
	"strings"
)

// Step is one IVR action. Known kinds:
//
//   say          : { text, voice?, language? }
//   pause        : { length? }
//   gather       : { input? "dtmf"|"speech", numDigits?, action, prompt? Step[] }
//   dial         : { to, callerId?, timeout? }
//   transfer     : { to }                    (alias for dial with friendly defaults)
//   record       : { action, maxLength?, transcribe? }
//   recognize    : { transcribeCallbackURL, maxLength?, prompt? Step[] }
//                  Records audio and POSTs the recording URL to transcribeCallbackURL
//                  (control plane), which calls the active ASR provider and binds
//                  {{recognized_text}} for the next IVR leg.
//   redirect     : { url }
//   reject       : {}
//   hangup       : {}
//   ai_agent     : { agentId, conversationId? }    (handled by control plane fetch)
type Step struct {
	Kind string         `json:"kind"`
	Args map[string]any `json:"args,omitempty"`
	// Nested children for steps like Gather that include a prompt.
	Prompt []Step `json:"prompt,omitempty"`
}

// Flow is the top-level shape stored in templates.variantsJson["VOICE"] or
// passed through as message.payload_json.
type Flow struct {
	Steps []Step `json:"steps"`
}

// Vars collects the per-call substitutions we expose inside a flow. We use
// map[string]string so the compile path doesn't need to do reflection on
// arbitrary JSON.
type Vars map[string]string

// CompileTwiML walks the steps and renders TwiML. action URLs are passed
// through verbatim; the caller is responsible for handing back absolute URLs
// pointing at the inbound-receiver `webhook/twilio/voice` route.
func CompileTwiML(flow Flow, vars Vars) (string, error) {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8"?><Response>`)
	if err := writeSteps(&b, flow.Steps, vars); err != nil {
		return "", err
	}
	b.WriteString(`</Response>`)
	return b.String(), nil
}

func writeSteps(b *strings.Builder, steps []Step, vars Vars) error {
	for _, s := range steps {
		switch s.Kind {
		case "say":
			text := template(asString(s.Args["text"]), vars)
			voice := asString(s.Args["voice"])
			lang := asString(s.Args["language"])
			b.WriteString(`<Say`)
			if voice != "" {
				b.WriteString(fmt.Sprintf(` voice=%q`, voice))
			}
			if lang != "" {
				b.WriteString(fmt.Sprintf(` language=%q`, lang))
			}
			b.WriteString(`>`)
			b.WriteString(xmlEscape(text))
			b.WriteString(`</Say>`)
		case "pause":
			if l, ok := s.Args["length"]; ok {
				b.WriteString(fmt.Sprintf(`<Pause length="%v"/>`, l))
			} else {
				b.WriteString(`<Pause/>`)
			}
		case "gather":
			input := defaultStr(asString(s.Args["input"]), "dtmf")
			action := template(asString(s.Args["action"]), vars)
			numDigits := asString(s.Args["numDigits"])
			method := defaultStr(asString(s.Args["method"]), "POST")
			b.WriteString(fmt.Sprintf(`<Gather input=%q action=%q method=%q`, input, action, method))
			if numDigits != "" {
				b.WriteString(fmt.Sprintf(` numDigits=%q`, numDigits))
			}
			b.WriteString(`>`)
			if err := writeSteps(b, s.Prompt, vars); err != nil {
				return err
			}
			b.WriteString(`</Gather>`)
		case "dial", "transfer":
			to := template(asString(s.Args["to"]), vars)
			callerId := template(asString(s.Args["callerId"]), vars)
			timeout := asString(s.Args["timeout"])
			b.WriteString(`<Dial`)
			if callerId != "" {
				b.WriteString(fmt.Sprintf(` callerId=%q`, callerId))
			}
			if timeout != "" {
				b.WriteString(fmt.Sprintf(` timeout=%q`, timeout))
			}
			b.WriteString(`>`)
			b.WriteString(xmlEscape(to))
			b.WriteString(`</Dial>`)
		case "record":
			action := template(asString(s.Args["action"]), vars)
			maxLen := defaultStr(asString(s.Args["maxLength"]), "120")
			transcribe := asString(s.Args["transcribe"]) == "true"
			b.WriteString(fmt.Sprintf(`<Record action=%q maxLength=%q`, action, maxLen))
			if transcribe {
				b.WriteString(` transcribe="true"`)
			}
			b.WriteString(`/>`)
		case "recognize":
			// Record the caller's speech then POST the recording to our ASR
			// transcription endpoint.  The control plane hits Deepgram/AssemblyAI
			// and passes {{recognized_text}} to the next IVR leg via the action URL.
			cbURL := template(asString(s.Args["transcribeCallbackURL"]), vars)
			maxLen := defaultStr(asString(s.Args["maxLength"]), "30")
			finishOnSilence := defaultStr(asString(s.Args["finishOnSilence"]), "2")
			b.WriteString(fmt.Sprintf(`<Record action=%q maxLength=%q finishOnSilence=%q recordingStatusCallback=%q/>`,
				cbURL, maxLen, finishOnSilence, cbURL))
		case "redirect":
			b.WriteString(fmt.Sprintf(`<Redirect>%s</Redirect>`, xmlEscape(template(asString(s.Args["url"]), vars))))
		case "reject":
			b.WriteString(`<Reject/>`)
		case "hangup":
			b.WriteString(`<Hangup/>`)
		case "ai_agent":
			// AI-driven turns happen out-of-band: redirect the call into the
			// control plane's voice-bridge endpoint, which streams audio to
			// the AI plane and posts results back via TwiML on the next leg.
			agentID := asString(s.Args["agentId"])
			conv := asString(s.Args["conversationId"])
			url := template(asString(s.Args["bridgeUrl"]), vars)
			if url == "" {
				url = fmt.Sprintf("%s/v1/voice/agent?agentId=%s&conversationId=%s",
					asString(s.Args["_publicBaseURL"]), agentID, conv)
			}
			b.WriteString(fmt.Sprintf(`<Redirect>%s</Redirect>`, xmlEscape(url)))
		default:
			return fmt.Errorf("ivr: unknown step kind %q", s.Kind)
		}
	}
	return nil
}

func asString(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return fmt.Sprintf("%v", v)
}

func defaultStr(s, def string) string {
	if s == "" {
		return def
	}
	return s
}

// template substitutes {{var}} occurrences using `vars`. Missing variables
// resolve to the empty string — the alternative (leaving the literal token
// in TwiML) leaks internal placeholders into the spoken prompt.
func template(s string, vars Vars) string {
	if s == "" || !strings.Contains(s, "{{") {
		return s
	}
	out := s
	for k, v := range vars {
		out = strings.ReplaceAll(out, "{{"+k+"}}", v)
	}
	return out
}

func xmlEscape(s string) string {
	var b strings.Builder
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}
