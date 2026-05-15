"""Pydantic response models — single definitions used by both sync and async clients."""
from __future__ import annotations

from datetime import datetime
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field

Channel = Literal[
    "EMAIL",
    "SMS",
    "WHATSAPP",
    "RCS",
    "VOICE",
    "PUSH",
    "IN_APP",
    "INSTAGRAM",
    "MESSENGER",
    "TELEGRAM",
    "LINE",
    "X_DM",
    "DISCORD",
    "SLACK_DM",
]

MessageStatus = Literal[
    "QUEUED",
    "SCHEDULED",
    "DISPATCHING",
    "SENT_TO_PROVIDER",
    "DELIVERED",
    "READ",
    "CLICKED",
    "FAILED",
    "EXPIRED",
    "CANCELLED",
    "RECEIVED",
    "PROCESSED",
]


class _Base(BaseModel):
    model_config = ConfigDict(extra="ignore", populate_by_name=True)


class Money(_Base):
    micros: int
    currency: str = "USD"


class Message(_Base):
    id: str
    channel: Channel
    status: MessageStatus
    to: str | None = Field(default=None, alias="toIdentifier")
    from_: str | None = Field(default=None, alias="fromIdentifier")
    subject: str | None = None
    created_at: datetime = Field(alias="createdAt")
    updated_at: datetime = Field(alias="updatedAt")
    delivered_at: datetime | None = Field(default=None, alias="deliveredAt")
    cost: Money | None = None


class Contact(_Base):
    id: str
    external_id: str | None = Field(default=None, alias="externalId")
    email: str | None = None
    phone_e164: str | None = Field(default=None, alias="phoneE164")
    whatsapp_e164: str | None = Field(default=None, alias="whatsappE164")
    first_name: str | None = Field(default=None, alias="firstName")
    last_name: str | None = Field(default=None, alias="lastName")
    attributes: dict[str, Any] | None = None


class AgentRunEvent(_Base):
    run_id: str = Field(alias="runId")
    kind: str
    payload: Any
    occurred_at: datetime = Field(alias="occurredAt")
