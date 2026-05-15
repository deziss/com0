// workflow-runtime — Temporal worker that drives Workflow runs.
//
// Each WorkflowRun row created by the control plane gets a Temporal
// workflow execution registered under its `temporalWorkflowId`. This
// service registers the workflow + its activities and lets Temporal handle
// scheduling, retries, durability.
//
// The actual workflow function (RunWorkflow) is data-driven: it loads the
// DSL graph from Postgres, walks nodes, and dispatches to activities for
// I/O steps (send_message, lookup_contact, http_call, etc.). New node
// types only require a new activity, not a new workflow definition.
package main

import (
	"context"
	"errors"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/com0/com0/services/workflow-runtime/internal/activities"
	"github.com/com0/com0/services/workflow-runtime/internal/config"
	"github.com/com0/com0/services/workflow-runtime/internal/store"
	"github.com/com0/com0/services/workflow-runtime/internal/worker"
	"github.com/prometheus/client_golang/prometheus/promhttp"
	"go.temporal.io/sdk/client"
	tworker "go.temporal.io/sdk/worker"
	"go.uber.org/zap"
)

func main() {
	logger, _ := zap.NewProduction()
	defer func() { _ = logger.Sync() }()

	cfg, err := config.Load()
	if err != nil {
		logger.Fatal("config", zap.Error(err))
	}

	ctx, cancel := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer cancel()

	st, err := store.New(ctx, cfg.DatabaseURL)
	if err != nil {
		logger.Fatal("store", zap.Error(err))
	}
	defer st.Close()

	cli, err := client.Dial(client.Options{HostPort: cfg.TemporalAddr, Namespace: cfg.TemporalNS})
	if err != nil {
		logger.Fatal("temporal dial", zap.Error(err))
	}
	defer cli.Close()

	w := tworker.New(cli, cfg.TaskQueue, tworker.Options{})
	w.RegisterWorkflow(worker.RunWorkflow)
	acts := activities.New(st, logger)
	w.RegisterActivity(acts.SendMessage)
	w.RegisterActivity(acts.HTTPCall)
	w.RegisterActivity(acts.LookupContact)
	w.RegisterActivity(acts.UpdateRunStatus)

	mux := http.NewServeMux()
	mux.Handle("/metrics", promhttp.Handler())
	mux.HandleFunc("/health", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte("ok"))
	})
	srv := &http.Server{Addr: cfg.MetricsAddr, Handler: mux, ReadHeaderTimeout: 3 * time.Second}
	go func() {
		if err := srv.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			logger.Error("metrics", zap.Error(err))
		}
	}()

	logger.Info("workflow-runtime starting",
		zap.String("temporal", cfg.TemporalAddr),
		zap.String("queue", cfg.TaskQueue),
	)
	if err := w.Run(ctx.Done()); err != nil {
		logger.Error("worker run", zap.Error(err))
	}

	shutdownCtx, cancelShut := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelShut()
	_ = srv.Shutdown(shutdownCtx)
}
