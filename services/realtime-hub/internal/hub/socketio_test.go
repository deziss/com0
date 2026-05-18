package hub

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestEncodeEvent_buildsValidV4Frame(t *testing.T) {
	frame, err := EncodeEvent("message:created", map[string]string{"id": "m1"})
	if err != nil {
		t.Fatal(err)
	}
	s := string(frame)
	if !strings.HasPrefix(s, "42[\"message:created\"") {
		t.Fatalf("expected 42[…] prefix, got %q", s)
	}
}

func TestDecode_event_extractsNameAndArgs(t *testing.T) {
	d, err := Decode([]byte(`42["typing",{"u":"alice"}]`))
	if err != nil {
		t.Fatal(err)
	}
	if d.Event != "typing" {
		t.Fatalf("event=%q, want typing", d.Event)
	}
	if len(d.Args) != 1 {
		t.Fatalf("args=%d, want 1", len(d.Args))
	}
	var got map[string]string
	if err := json.Unmarshal(d.Args[0], &got); err != nil {
		t.Fatal(err)
	}
	if got["u"] != "alice" {
		t.Fatalf("got %v", got)
	}
}

func TestDecode_namespaceParsing(t *testing.T) {
	d, err := Decode([]byte(`42/conv/abc,["hello"]`))
	if err != nil {
		t.Fatal(err)
	}
	if d.Namespace != "/conv/abc" {
		t.Fatalf("ns=%q", d.Namespace)
	}
	if d.Event != "hello" {
		t.Fatalf("event=%q", d.Event)
	}
}

func TestDecode_ping_isControlFrame(t *testing.T) {
	d, err := Decode([]byte(`2`))
	if err != nil {
		t.Fatal(err)
	}
	if d.EngineType != '2' {
		t.Fatalf("engine type %q", d.EngineType)
	}
	if d.Event != "" {
		t.Fatalf("ping should not produce an event, got %q", d.Event)
	}
}

func TestNewHandshake_includesPingFields(t *testing.T) {
	frame := NewHandshake("sid-1")
	if frame[0] != '0' {
		t.Fatalf("expected EIO open prefix, got %q", frame[0])
	}
	var payload HandshakePayload
	if err := json.Unmarshal(frame[1:], &payload); err != nil {
		t.Fatal(err)
	}
	if payload.SID != "sid-1" {
		t.Fatalf("sid=%q", payload.SID)
	}
	if payload.PingInterval == 0 || payload.PingTimeout == 0 {
		t.Fatalf("ping fields zero: %+v", payload)
	}
}

func TestFormatNamespace_normalises(t *testing.T) {
	cases := []struct{ in, want string }{
		{"", "/"},
		{"/", "/"},
		{"conv", "/conv"},
		{"/conv", "/conv"},
	}
	for _, c := range cases {
		if got := FormatNamespace(c.in); got != c.want {
			t.Errorf("FormatNamespace(%q)=%q, want %q", c.in, got, c.want)
		}
	}
}
