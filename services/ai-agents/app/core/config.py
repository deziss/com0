"""Settings — Pydantic-validated environment config."""
from __future__ import annotations

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    service_name: str = "com0-ai-agents"
    port: int = Field(5000, alias="AI_PLANE_PORT")
    log_level: str = "INFO"
    cors_origins: list[str] = ["http://localhost:3001", "http://localhost:3002"]

    # Storage
    database_url: str = Field(..., alias="DATABASE_URL")
    redis_url: str = Field("redis://localhost:6379/1", alias="REDIS_URL")
    qdrant_url: str = "http://localhost:6333"

    # Messaging
    rabbitmq_url: str = Field(..., alias="RABBITMQ_URL")
    kafka_brokers: str = Field("localhost:9092", alias="KAFKA_BROKERS")
    pulsar_url: str = Field("pulsar://localhost:6650", alias="PULSAR_BROKER_URL")

    # LLM providers — leave any blank to disable that provider.
    anthropic_api_key: str | None = Field(None, alias="ANTHROPIC_API_KEY")
    openai_api_key: str | None = Field(None, alias="OPENAI_API_KEY")
    google_api_key: str | None = Field(None, alias="GOOGLE_API_KEY")
    azure_openai_endpoint: str | None = Field(None, alias="AZURE_OPENAI_ENDPOINT")
    azure_openai_api_key: str | None = Field(None, alias="AZURE_OPENAI_API_KEY")
    mistral_api_key: str | None = Field(None, alias="MISTRAL_API_KEY")

    # Observability
    otel_endpoint: str = Field("http://localhost:4317", alias="OTEL_EXPORTER_OTLP_ENDPOINT")
    langfuse_host: str | None = Field(None, alias="LANGFUSE_HOST")
    langfuse_public_key: str | None = Field(None, alias="LANGFUSE_PUBLIC_KEY")
    langfuse_secret_key: str | None = Field(None, alias="LANGFUSE_SECRET_KEY")

    # Conversational-IVR provider keys.
    deepgram_api_key: str | None = Field(None, alias="DEEPGRAM_API_KEY")
    elevenlabs_api_key: str | None = Field(None, alias="ELEVENLABS_API_KEY")
    elevenlabs_voice_id: str = Field("EXAVITQu4vr4xnSDxMaL", alias="ELEVENLABS_VOICE_ID")

    # BYOK envelope-encryption master key. Base64-encoded 32-byte Fernet key.
    # In production this is fetched from AWS KMS / GCP KMS / Vault and rotated;
    # the local default lets dev run without provisioning a KMS.
    byok_master_key: str | None = Field(None, alias="BYOK_MASTER_KEY")

    # Defaults
    default_model: str = "anthropic:claude-opus-4-7"
    default_embed_model: str = "BAAI/bge-large-en-v1.5"
    embed_dims: int = 1024


settings = Settings()  # type: ignore[call-arg]
