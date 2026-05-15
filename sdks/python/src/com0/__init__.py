"""Com0 Python SDK.

Two clients — pick one to match your codebase:

    >>> from com0 import Com0
    >>> client = Com0(api_key="com0_live_...")          # sync
    >>> client.messages.send(channel="SMS", to="+1...", body={"text": "hi"})

    >>> from com0 import AsyncCom0
    >>> async with AsyncCom0(api_key="com0_live_...") as client:  # async
    ...     await client.messages.send(channel="SMS", to="+1...", body={"text": "hi"})

Webhook signature verification:

    >>> from com0.webhooks import verify_webhook
    >>> event = verify_webhook(secret, signature_header, raw_body)
"""

from com0.client import AsyncCom0, Com0
from com0.errors import (
    Com0AuthError,
    Com0Error,
    Com0NetworkError,
    Com0NotFoundError,
    Com0RateLimitError,
    Com0ServerError,
    Com0ValidationError,
)
from com0.models import Channel, Contact, Message, MessageStatus

__all__ = [
    "Com0",
    "AsyncCom0",
    "Com0Error",
    "Com0AuthError",
    "Com0NetworkError",
    "Com0NotFoundError",
    "Com0RateLimitError",
    "Com0ServerError",
    "Com0ValidationError",
    "Channel",
    "Contact",
    "Message",
    "MessageStatus",
]

__version__ = "0.1.0"
