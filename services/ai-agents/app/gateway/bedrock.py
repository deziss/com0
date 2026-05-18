# Dedicated Bedrock account routing for enterprise tenants.
#
# When a tenant's llm_credentials row for provider='bedrock' contains
# use_dedicated_account=true, traffic routes through their own Bedrock
# cross-account role or IAM credentials.  The toggle
# bedrock_dedicated_enabled=false falls back to platform creds without
# touching the credential row (ops can flip it without a deploy).
from __future__ import annotations

import json
from collections.abc import AsyncIterator
from dataclasses import dataclass, field


@dataclass
class BedrockCredential:
    aws_access_key_id: str = ""
    aws_secret_access_key: str = ""
    aws_region: str = "us-east-1"
    bedrock_account_id: str = ""
    use_dedicated_account: bool = False
    bedrock_dedicated_enabled: bool = True


def parse_bedrock_credential(raw_json: str) -> BedrockCredential:
    try:
        data = json.loads(raw_json)
    except (json.JSONDecodeError, TypeError):
        return BedrockCredential()
    return BedrockCredential(
        aws_access_key_id=data.get("aws_access_key_id", ""),
        aws_secret_access_key=data.get("aws_secret_access_key", ""),
        aws_region=data.get("aws_region", "us-east-1"),
        bedrock_account_id=data.get("bedrock_account_id", ""),
        use_dedicated_account=bool(data.get("use_dedicated_account", False)),
        bedrock_dedicated_enabled=bool(data.get("bedrock_dedicated_enabled", True)),
    )


def make_bedrock_client(cred: BedrockCredential, fallback_region: str = "us-east-1"):
    """Return a boto3 bedrock-runtime client for dedicated-account routing.

    Returns None when dedicated routing is disabled or toggled off, signalling
    the caller to fall back to the platform credentials path.
    """
    if not cred.use_dedicated_account or not cred.bedrock_dedicated_enabled:
        return None

    try:
        import boto3  # type: ignore[import]
    except ImportError as exc:
        raise ImportError(
            "boto3 is required for dedicated Bedrock routing: pip install boto3"
        ) from exc

    return boto3.client(
        "bedrock-runtime",
        region_name=cred.aws_region or fallback_region,
        aws_access_key_id=cred.aws_access_key_id or None,
        aws_secret_access_key=cred.aws_secret_access_key or None,
    )


async def invoke_stream(
    client,
    model_id: str,
    messages: list,
    system: str | None = None,
    max_tokens: int = 4096,
) -> AsyncIterator[str]:
    """Async generator streaming text chunks from the Bedrock Converse API."""
    import asyncio

    body: dict = {
        "messages": messages,
        "inferenceConfig": {"maxTokens": max_tokens},
    }
    if system:
        body["system"] = [{"text": system}]

    loop = asyncio.get_event_loop()

    def _call():
        return client.invoke_model_with_response_stream(
            modelId=model_id,
            body=json.dumps(body),
            contentType="application/json",
            accept="application/json",
        )

    response = await loop.run_in_executor(None, _call)
    stream = response.get("body")

    for event in stream:
        chunk = event.get("chunk", {})
        if not chunk:
            continue
        payload = json.loads(chunk.get("bytes", b"{}"))
        delta = (
            payload.get("contentBlockDelta", {})
            .get("delta", {})
            .get("text", "")
        )
        if delta:
            yield delta
