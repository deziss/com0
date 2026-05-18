package mime

import (
	"strings"
	"testing"
	"time"
)

func fixedTime() time.Time {
	t, _ := time.Parse(time.RFC3339, "2026-05-18T12:00:00Z")
	return t
}

func TestBuild_text_only(t *testing.T) {
	m := &Message{
		From: "Alice <alice@example.com>", To: []string{"bob@example.com"},
		Subject: "hi", TextBody: "hello bob",
		Date: fixedTime(), MessageID: "mid-1",
	}
	out, err := Build(m)
	if err != nil {
		t.Fatal(err)
	}
	s := string(out)
	if !strings.Contains(s, "Content-Type: text/plain") {
		t.Errorf("missing text/plain header in:\n%s", s)
	}
	if !strings.Contains(s, "hello bob") {
		t.Errorf("body missing")
	}
	if strings.Contains(s, "multipart/") {
		t.Errorf("text-only should not be multipart")
	}
}

func TestBuild_multipart_alternative_when_both_bodies(t *testing.T) {
	m := &Message{
		From: "a@e.com", To: []string{"b@e.com"},
		Subject: "hi", TextBody: "hello", HTMLBody: "<p>hello</p>",
		Date: fixedTime(), MessageID: "mid-2",
	}
	out, _ := Build(m)
	s := string(out)
	if !strings.Contains(s, "multipart/alternative") {
		t.Errorf("expected multipart/alternative")
	}
	if !strings.Contains(s, "text/plain") || !strings.Contains(s, "text/html") {
		t.Errorf("both parts must appear")
	}
}

func TestBuild_multipart_mixed_when_attachment(t *testing.T) {
	m := &Message{
		From: "a@e.com", To: []string{"b@e.com"},
		Subject: "report", TextBody: "see attached.",
		Attachments: []Attachment{
			{Filename: "r.txt", ContentType: "text/plain", Data: []byte("hello")},
		},
		Date: fixedTime(), MessageID: "mid-3",
	}
	out, _ := Build(m)
	s := string(out)
	if !strings.Contains(s, "multipart/mixed") {
		t.Errorf("expected multipart/mixed")
	}
	if !strings.Contains(s, `filename="r.txt"`) {
		t.Errorf("attachment filename missing")
	}
	if !strings.Contains(s, "base64") {
		t.Errorf("attachment must be base64")
	}
}

func TestBuild_list_unsubscribe_headers(t *testing.T) {
	m := &Message{
		From: "a@e.com", To: []string{"b@e.com"},
		Subject: "hi", TextBody: "hi",
		ListUnsubscribe:     "https://com0.dev/unsub?t=abc",
		ListUnsubscribePOST: true,
		Date: fixedTime(), MessageID: "mid-4",
	}
	out, _ := Build(m)
	s := string(out)
	if !strings.Contains(s, "List-Unsubscribe: <https://com0.dev/unsub?t=abc>") {
		t.Errorf("List-Unsubscribe missing")
	}
	if !strings.Contains(s, "List-Unsubscribe-Post: List-Unsubscribe=One-Click") {
		t.Errorf("RFC 8058 one-click header missing")
	}
}

func TestBuild_subject_qencodes_non_ascii(t *testing.T) {
	m := &Message{
		From: "a@e.com", To: []string{"b@e.com"},
		Subject: "héllo 你好", TextBody: "x",
		Date: fixedTime(), MessageID: "mid-5",
	}
	out, _ := Build(m)
	s := string(out)
	if !strings.Contains(s, "=?utf-8?q?") && !strings.Contains(s, "=?utf-8?Q?") {
		t.Errorf("expected Q-encoded subject, got:\n%s", s)
	}
}

func TestBuild_empty_rejects(t *testing.T) {
	_, err := Build(&Message{
		From: "a@e.com", To: []string{"b@e.com"},
		Date: fixedTime(),
	})
	if err == nil {
		t.Fatal("expected ErrEmpty")
	}
}

func TestBuild_deterministic_with_pinned_boundary(t *testing.T) {
	m := &Message{
		From: "a@e.com", To: []string{"b@e.com"},
		Subject: "hi", TextBody: "x", HTMLBody: "<p>x</p>",
		Date: fixedTime(), MessageID: "mid-7",
		InnerBoundary: "INNER-PIN", OuterBoundary: "OUTER-PIN",
	}
	a, _ := Build(m)
	b, _ := Build(m)
	if string(a) != string(b) {
		t.Errorf("build is not deterministic")
	}
}
