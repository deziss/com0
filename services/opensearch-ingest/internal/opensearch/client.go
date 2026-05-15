// Package opensearch wraps the bulk API + index template setup.
package opensearch

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/opensearch-project/opensearch-go/v4"
	"github.com/opensearch-project/opensearch-go/v4/opensearchapi"
	"go.uber.org/zap"
)

type Client struct {
	api *opensearchapi.Client
	log *zap.Logger
}

func New(url, user, pass string, log *zap.Logger) (*Client, error) {
	cfg := opensearchapi.Config{
		Client: opensearch.Config{
			Addresses: strings.Split(url, ","),
			Username:  user,
			Password:  pass,
		},
	}
	api, err := opensearchapi.NewClient(cfg)
	if err != nil {
		return nil, err
	}
	return &Client{api: api, log: log}, nil
}

// EnsureTemplates installs index templates for the two index families. Run
// at startup so a fresh cluster is functional without operator help.
func (c *Client) EnsureTemplates(ctx context.Context) error {
	templates := []struct {
		name string
		body string
	}{
		{
			name: "com0-message-events",
			body: `{
				"index_patterns": ["com0-message-events-*"],
				"template": {
					"settings": {
						"number_of_shards": 3,
						"number_of_replicas": 1,
						"refresh_interval": "5s"
					},
					"mappings": {
						"dynamic": "strict",
						"properties": {
							"messageId":         { "type": "keyword" },
							"tenantId":          { "type": "keyword" },
							"projectId":         { "type": "keyword" },
							"channel":           { "type": "keyword" },
							"kind":              { "type": "keyword" },
							"status":            { "type": "keyword" },
							"provider":          { "type": "keyword" },
							"providerMessageId": { "type": "keyword" },
							"toIdentifier":      { "type": "keyword" },
							"fromIdentifier":    { "type": "keyword" },
							"subject":           { "type": "text" },
							"body":              { "type": "text" },
							"occurredAt":        { "type": "date" },
							"details":           { "type": "object", "enabled": false }
						}
					}
				}
			}`,
		},
		{
			name: "com0-messages",
			body: `{
				"index_patterns": ["com0-messages-*"],
				"template": {
					"settings": {
						"number_of_shards": 3,
						"number_of_replicas": 1,
						"refresh_interval": "5s"
					},
					"mappings": {
						"dynamic": "strict",
						"properties": {
							"messageId":         { "type": "keyword" },
							"tenantId":          { "type": "keyword" },
							"projectId":         { "type": "keyword" },
							"channel":           { "type": "keyword" },
							"latestStatus":      { "type": "keyword" },
							"latestKind":        { "type": "keyword" },
							"toIdentifier":      { "type": "keyword" },
							"fromIdentifier":    { "type": "keyword" },
							"providerMessageId": { "type": "keyword" },
							"updatedAt":         { "type": "date" }
						}
					}
				}
			}`,
		},
	}
	for _, t := range templates {
		_, err := c.api.IndexTemplate.Create(
			ctx,
			opensearchapi.IndexTemplateCreateReq{
				IndexTemplate: t.name,
				Body:           strings.NewReader(t.body),
			},
		)
		if err != nil {
			return fmt.Errorf("create template %s: %w", t.name, err)
		}
		c.log.Debug("ensured index template", zap.String("name", t.name))
	}
	return nil
}

// BulkOp is one operation in a bulk request.
type BulkOp struct {
	Index    string             // target index name (with date suffix)
	ID       string             // doc id
	Action   string             // "index" or "update"
	Source   any                // for index: the doc; for update: see below
	UpdateOn map[string]any     // for update: the {doc, doc_as_upsert} body
}

// Bulk runs a single bulk request. Returns nil on full success; if any
// item failed, returns an error containing the failure summary so the
// caller can decide whether to commit offsets.
func (c *Client) Bulk(ctx context.Context, ops []BulkOp) error {
	if len(ops) == 0 {
		return nil
	}
	var buf bytes.Buffer
	for _, op := range ops {
		header := map[string]any{op.Action: map[string]any{"_index": op.Index, "_id": op.ID}}
		hdr, _ := json.Marshal(header)
		buf.Write(hdr)
		buf.WriteByte('\n')
		var body []byte
		if op.Action == "update" {
			body, _ = json.Marshal(map[string]any{
				"doc":             op.UpdateOn,
				"doc_as_upsert":   true,
			})
		} else {
			body, _ = json.Marshal(op.Source)
		}
		buf.Write(body)
		buf.WriteByte('\n')
	}

	resp, err := c.api.Bulk(ctx, opensearchapi.BulkReq{Body: &buf})
	if err != nil {
		return err
	}
	if resp == nil || resp.Inspect().Response == nil {
		return nil
	}
	if resp.Errors {
		// Surface the first failure so it lands in logs; the rest of the
		// batch is replayed since we don't commit offsets.
		for _, item := range resp.Items {
			for action, m := range item {
				if m.Status >= 400 {
					body := readErrBody(resp.Inspect().Response)
					return fmt.Errorf("bulk %s status=%d body=%s", action, m.Status, body[:min(len(body), 200)])
				}
			}
		}
	}
	return nil
}

func readErrBody(res *http.Response) string {
	if res == nil || res.Body == nil {
		return ""
	}
	buf, err := io.ReadAll(res.Body)
	if err != nil {
		return ""
	}
	return string(buf)
}

func min(a, b int) int {
	if a < b {
		return a
	}
	return b
}
