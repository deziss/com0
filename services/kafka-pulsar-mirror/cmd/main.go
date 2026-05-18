// Kafka → Pulsar mirror.
//
// Plan §5.1 hands Kafka the "internal event log" role and Pulsar the
// "geo-replicated streams + customer-facing event-streaming product"
// role. This service is the bridge between the two: it consumes one or
// more Kafka topics from the internal cluster and republishes each
// message onto the corresponding Pulsar namespace/topic on the
// customer-facing cluster, mapping the Kafka partition key to the
// Pulsar message key for ordered routing.
//
// Why not Kafka MirrorMaker 2:
//   • MM2 is cluster→cluster, Kafka↔Kafka only.
//   • Per-tenant ACLs + Pulsar topic-level subscriptions need
//     translation, not just transport.
//   • KoP gives customers a Kafka API on the Pulsar cluster, but the
//     event source on our side is still Kafka — somebody needs to
//     bridge writes. That is this binary.
//
// Operationally this is a competing-consumer service: scale by adding
// pods, each in the same Kafka consumer group. At-least-once delivery
// is guaranteed by committing offsets only *after* the Pulsar SendAck
// returns; duplicates on Pulsar are deduped by the broker because we
// set ``deduplicationEnabled=true`` on the namespace and key every
// message with a stable producer name.
package main

import (
	"context"
	"flag"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/com0/com0/services/kafka-pulsar-mirror/internal/mirror"
)

func main() {
	cfgPath := flag.String("config", "config.yaml", "path to mirror config")
	flag.Parse()

	cfg, err := mirror.LoadConfig(*cfgPath)
	if err != nil {
		log.Fatalf("config: %v", err)
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	m, err := mirror.New(cfg)
	if err != nil {
		log.Fatalf("mirror init: %v", err)
	}
	defer m.Close()

	log.Printf("kafka→pulsar mirror starting: %d topic mappings", len(cfg.Mappings))
	if err := m.Run(ctx); err != nil && ctx.Err() == nil {
		log.Fatalf("mirror loop: %v", err)
	}
	log.Print("kafka→pulsar mirror exited cleanly")
}
