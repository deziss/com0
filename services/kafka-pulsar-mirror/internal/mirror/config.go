package mirror

import (
	"fmt"
	"os"
	"strings"
)

// Config is intentionally small — broker URLs + a list of topic mappings.
// Real deployments source the broker URLs from env (Helm / kube-secret).
type Config struct {
	KafkaBrokers   []string
	KafkaGroupID   string
	PulsarURL      string
	PulsarToken    string
	Mappings       []Mapping
	MaxBatchSize   int
}

// Mapping describes one Kafka topic → Pulsar topic relay.
type Mapping struct {
	KafkaTopic   string
	PulsarTopic  string  // e.g. persistent://com0/tenants/<id>/messages
	KeyField     string  // optional JSON field to lift into Pulsar message key
}

// LoadConfig reads a config file. The format is intentionally trivial —
// `key=value` per line, mappings as `map=kafka_topic:pulsar_topic[:key]`
// — so we don't pull in a YAML dep for a service this narrow. Tests
// use ``LoadFromString`` directly.
func LoadConfig(path string) (*Config, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read config: %w", err)
	}
	return LoadFromString(string(data))
}

func LoadFromString(s string) (*Config, error) {
	cfg := &Config{
		KafkaGroupID: "com0-mirror",
		MaxBatchSize: 100,
	}
	for i, raw := range strings.Split(s, "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		k, v, ok := strings.Cut(line, "=")
		if !ok {
			return nil, fmt.Errorf("config line %d: missing '='", i+1)
		}
		k = strings.TrimSpace(k)
		v = strings.TrimSpace(v)
		switch k {
		case "kafka_brokers":
			cfg.KafkaBrokers = splitCSV(v)
		case "kafka_group_id":
			cfg.KafkaGroupID = v
		case "pulsar_url":
			cfg.PulsarURL = v
		case "pulsar_token":
			cfg.PulsarToken = v
		case "max_batch":
			cfg.MaxBatchSize = atoiOr(v, 100)
		case "map":
			m, err := parseMapping(v)
			if err != nil {
				return nil, fmt.Errorf("config line %d: %w", i+1, err)
			}
			cfg.Mappings = append(cfg.Mappings, m)
		default:
			return nil, fmt.Errorf("config line %d: unknown key %q", i+1, k)
		}
	}
	if err := cfg.validate(); err != nil {
		return nil, err
	}
	return cfg, nil
}

func parseMapping(v string) (Mapping, error) {
	// We use ``|`` as the field separator instead of ``:`` because
	// Pulsar topic URLs (``persistent://...``) already contain colons.
	parts := strings.Split(v, "|")
	if len(parts) < 2 {
		return Mapping{}, fmt.Errorf("map needs kafka|pulsar[|key_field]")
	}
	m := Mapping{
		KafkaTopic:  strings.TrimSpace(parts[0]),
		PulsarTopic: strings.TrimSpace(parts[1]),
	}
	if len(parts) >= 3 {
		m.KeyField = strings.TrimSpace(parts[2])
	}
	return m, nil
}

func (c *Config) validate() error {
	if len(c.KafkaBrokers) == 0 {
		return fmt.Errorf("kafka_brokers required")
	}
	if c.PulsarURL == "" {
		return fmt.Errorf("pulsar_url required")
	}
	if len(c.Mappings) == 0 {
		return fmt.Errorf("at least one topic mapping required")
	}
	return nil
}

func splitCSV(s string) []string {
	out := []string{}
	for _, p := range strings.Split(s, ",") {
		p = strings.TrimSpace(p)
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

func atoiOr(s string, d int) int {
	n := 0
	for _, ch := range s {
		if ch < '0' || ch > '9' {
			return d
		}
		n = n*10 + int(ch-'0')
	}
	if n == 0 {
		return d
	}
	return n
}
