# com0-go

Official Go SDK for [Com0](https://com0.dev) — universal enterprise communication platform.

```bash
go get github.com/com0/com0-go
```

## Send a message

```go
package main

import (
    "context"
    "log"
    "os"

    "github.com/com0/com0-go"
)

func main() {
    cli, err := com0.New(com0.WithAPIKey(os.Getenv("COM0_API_KEY")))
    if err != nil { log.Fatal(err) }

    msg, err := cli.Messages.Send(context.Background(), &com0.SendMessageInput{
        Channel: com0.ChannelSMS,
        To:      "+15555550123",
        Body:    map[string]any{"text": "Your verification code is 421930."},
        IdempotencyKey: "verify-user-42-1735689600",
    })
    if err != nil { log.Fatal(err) }
    log.Println(msg.ID, msg.Status)
}
```

## Verify webhooks

```go
import "github.com/com0/com0-go/webhooks"

http.HandleFunc("/webhooks/com0", func(w http.ResponseWriter, r *http.Request) {
    body, _ := io.ReadAll(r.Body)
    event, err := webhooks.Verify(secret, r.Header.Get("X-Com0-Signature"), body, 0)
    if err != nil {
        w.WriteHeader(http.StatusUnauthorized)
        return
    }
    // event.Topic, event.Data, ...
    w.WriteHeader(http.StatusNoContent)
})
```

## Features

- Typed client with retries (exponential jitter, `Retry-After`-aware)
- Idempotency keys per request
- Structured errors (`*com0.AuthError`, `*com0.RateLimitError`, `*com0.ServerError`, `*com0.NetworkError`, `*com0.ValidationError`)
- Webhook signature verification with replay protection (`com0/webhooks`)

## License

MIT
