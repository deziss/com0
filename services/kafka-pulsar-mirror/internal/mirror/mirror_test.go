package mirror

import (
	"context"
	"errors"
	"testing"
)

type stubConsumer struct {
	msgs    []*Message
	pos     int
	commits []*Message
}

func (s *stubConsumer) Poll(_ context.Context) (*Message, error) {
	if s.pos >= len(s.msgs) {
		return nil, errors.New("done")
	}
	m := s.msgs[s.pos]
	s.pos++
	return m, nil
}
func (s *stubConsumer) Commit(_ context.Context, m *Message) error {
	s.commits = append(s.commits, m)
	return nil
}
func (s *stubConsumer) Close() error { return nil }

type stubProducer struct {
	sent []struct{ Topic, Key string; Body []byte }
}

func (p *stubProducer) Send(_ context.Context, topic, key string, body []byte) error {
	p.sent = append(p.sent, struct {
		Topic, Key string
		Body       []byte
	}{topic, key, body})
	return nil
}
func (p *stubProducer) Close() error { return nil }

func TestRun_routes_kafka_to_pulsar(t *testing.T) {
	cfg, err := LoadFromString(`
kafka_brokers = localhost:9092
pulsar_url    = pulsar://localhost:6650
map           = com0.events.message.v1|persistent://com0/events/messages
`)
	if err != nil {
		t.Fatal(err)
	}
	c := &stubConsumer{msgs: []*Message{
		{Topic: "com0.events.message.v1", Key: "k1", RawValue: []byte(`{"a":1}`)},
	}}
	p := &stubProducer{}
	m := NewWithClients(cfg, c, p)
	_ = m.Run(context.Background())

	if len(p.sent) != 1 || p.sent[0].Topic != "persistent://com0/events/messages" {
		t.Fatalf("expected one send to mapped topic, got %+v", p.sent)
	}
	if p.sent[0].Key != "k1" {
		t.Fatalf("expected fallback to kafka key, got %q", p.sent[0].Key)
	}
	if len(c.commits) != 1 {
		t.Fatalf("expected one commit, got %d", len(c.commits))
	}
}

func TestRun_extracts_key_from_payload_when_field_configured(t *testing.T) {
	cfg, err := LoadFromString(`
kafka_brokers = localhost:9092
pulsar_url    = pulsar://localhost:6650
map           = msgs|persistent://com0/events|tenant_id
`)
	if err != nil {
		t.Fatal(err)
	}
	c := &stubConsumer{msgs: []*Message{
		{Topic: "msgs", Key: "kafka-key", RawValue: []byte(`{"tenant_id":"t-1","x":2}`)},
	}}
	p := &stubProducer{}
	m := NewWithClients(cfg, c, p)
	_ = m.Run(context.Background())

	if p.sent[0].Key != "t-1" {
		t.Fatalf("expected lifted key, got %q", p.sent[0].Key)
	}
}

func TestRun_skips_unmapped_topic(t *testing.T) {
	cfg, err := LoadFromString(`
kafka_brokers = localhost:9092
pulsar_url    = pulsar://localhost:6650
map           = msgs|persistent://com0/events
`)
	if err != nil {
		t.Fatal(err)
	}
	c := &stubConsumer{msgs: []*Message{
		{Topic: "unrelated", Key: "k", RawValue: []byte(`{}`)},
	}}
	p := &stubProducer{}
	m := NewWithClients(cfg, c, p)
	_ = m.Run(context.Background())

	if len(p.sent) != 0 {
		t.Fatalf("expected no sends for unmapped topic, got %d", len(p.sent))
	}
	if len(c.commits) != 1 {
		t.Fatalf("expected commit even for skipped, got %d", len(c.commits))
	}
}
