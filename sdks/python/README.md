# com0 — Python SDK

Official Python SDK for [Com0](https://com0.dev) — universal enterprise communication platform.

```bash
pip install com0
```

## Sync usage

```python
from com0 import Com0

with Com0(api_key="com0_live_...") as client:
    msg = client.messages.send(
        channel="SMS",
        to="+15555550123",
        body={"text": "Your verification code is 421930."},
        idempotency_key="verify-user-42-1735689600",
    )
    print(msg.id, msg.status)
```

## Async usage

```python
import asyncio
from com0 import AsyncCom0

async def main():
    async with AsyncCom0(api_key="com0_live_...") as client:
        msg = await client.messages.send(channel="EMAIL", to="alex@example.com",
                                         body={"subject": "Hi", "text": "Hello!"})
        print(msg.id)

asyncio.run(main())
```

## Webhooks

```python
from fastapi import FastAPI, Request, Response
from com0.webhooks import verify_webhook, WebhookVerificationError

app = FastAPI()

@app.post("/webhooks/com0")
async def hook(request: Request):
    try:
        event = verify_webhook(
            signing_secret=settings.webhook_secret,
            signature_header=request.headers["x-com0-signature"],
            body=await request.body(),    # raw bytes — do not re-parse JSON
        )
    except WebhookVerificationError:
        return Response(status_code=401)
    # event["topic"], event["data"], …
    return Response(status_code=204)
```

## Features

- Sync + async clients with identical surfaces
- Automatic retries (exponential backoff + jitter, `Retry-After`-aware)
- Idempotency keys per request
- Pydantic response models
- Webhook signature verification with replay protection
- Server-Sent Events streaming for AI agent runs (`async for event in client.agents.stream_run(run_id)`)

## License

MIT
