import secrets
from pathlib import Path

from pydantic import Field, field_validator, model_validator
from pydantic_settings import BaseSettings, SettingsConfigDict

from app.services.bootstrap_token import MIN_LENGTH as MIN_SESSION_TOKEN_LENGTH
from app.services.bootstrap_token import SessionTokenFileError, load_or_create_session_token

# SESSION_TOKEN vindo do .env é uma senha escolhida pelo humano (lab local, 127.0.0.1): aceita curta. O limite de
# 5 tentativas/min por IP (auth_session) é a defesa. O token gerado em arquivo continua forte (MIN_SESSION_TOKEN_LENGTH).
MIN_ENV_SESSION_TOKEN_LENGTH = 4

# Placeholders publicados em documentação antiga; nunca aceitos como senha real.
KNOWN_INSECURE_PASSWORDS = {"biblo_secret_pass", "biblo_dev_pass", "postgres", "changeme"}


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    BIBLO_ENV: str = "dev"

    # Banco: notas, revisões, anexos, índice e vetores (fonte das notas; o índice de busca é derivado).
    DB_USER: str = "biblo"
    DB_PASSWORD: str
    DB_NAME: str = "biblo"
    DB_HOST: str = "biblo_postgres"
    DB_PORT: int = 5432

    # Gateway de chat OpenAI-compatível (LiteLLM do AILab ou Ollama /v1).
    LLM_BASE_URL: str = "http://ailab_litellm:4000/v1"
    # A chave do chat/embeddings não vem do ambiente: só da tela de Configurações (data/settings.json).
    LLM_TIMEOUT_SECONDS: float = 120.0

    # Embeddings: ollama | openai (LiteLLM /v1/embeddings) | none (só busca textual).
    EMBEDDING_PROVIDER: str = "ollama"
    EMBEDDING_BASE_URL: str = "http://host.docker.internal:11434"
    EMBEDDING_MODEL: str = "nomic-embed-text"
    EMBEDDING_DIM: int = 768

    MAX_DOCUMENT_MB: int = 5
    MAX_CHUNKS_PER_DOC: int = 100
    RAG_MAX_CONTEXT_TOKENS: int = 4000
    RAG_TOP_K: int = 8
    CHAT_RATE_LIMIT_PER_MINUTE: int = 10

    # Origens e hosts aceitos (anti-CSRF e anti-DNS-rebinding).
    # IP fixo do biblo_web na biblo_net: pedido cujo par TCP é este IP é a sessão humana (docker-compose.yml).
    WEB_PROXY_IP: str = "172.31.61.10"
    ALLOWED_HOSTS: list[str] = ["localhost", "127.0.0.1", "biblo_api"]
    # 6110: web do compose (nginx); 6122: o mesmo web embutido no Athena pelo labframe (../labframe/Caddyfile, que
    # repassa a Origin como veio); 2010: Vite em dev (web/vite.config.ts), com proxy /api.
    ALLOWED_ORIGINS: list[str] = [
        "http://localhost:6110",
        "http://127.0.0.1:6110",
        "http://localhost:6122",
        "http://127.0.0.1:6122",
        "http://localhost:2010",
        "http://127.0.0.1:2010",
    ]

    # Token do header X-Biblo-Token para scripts do humano. Opcional: vazio = a API o gera
    # em SESSION_TOKEN_FILE na primeira subida (KB-T09). Com valor no ambiente, ele tem prioridade. Fora do repr.
    SESSION_TOKEN: str = Field(default="", repr=False)
    SESSION_TOKEN_FILE: Path = Path("/data/.session-token")

    # Provisionamento do token de serviço do Vegapunk (KB-T09): diretório compartilhado com o ailab_vegapunk (leitura lá).
    BIBLO_SERVICE_TOKEN_DIR: Path = Path("/run/biblo-service")
    # AK-T02: athena.token em diretório dedicado (só ele); o Athena monta o diretório :ro e vê a rotação sem reinício.
    BIBLO_ATHENA_TOKEN_DIR: Path = Path("/run/biblo-athena")

    @field_validator("DB_PASSWORD")
    @classmethod
    def validate_db_password(cls, v: str) -> str:
        if not v.strip():
            raise ValueError("DB_PASSWORD não pode ser vazio. Defina uma senha no .env")
        if v.strip() in KNOWN_INSECURE_PASSWORDS:
            raise ValueError("DB_PASSWORD usa um placeholder público. Gere uma senha nova no .env")
        return v

    @model_validator(mode="after")
    def require_session_token(self) -> "Settings":
        """Token forte fora de teste: do ambiente (prioridade) ou do arquivo, que a API gera na primeira subida."""
        token = self.SESSION_TOKEN.strip()
        self.SESSION_TOKEN = token  # o X-Biblo-Token compara exatamente o valor que passou na validação
        if self.BIBLO_ENV == "test":
            if not token:
                self.SESSION_TOKEN = secrets.token_urlsafe(32)
            return self
        if not token:
            try:
                self.SESSION_TOKEN = load_or_create_session_token(self.SESSION_TOKEN_FILE, MIN_SESSION_TOKEN_LENGTH)
            except SessionTokenFileError as exc:
                raise ValueError(str(exc)) from None
            return self
        if len(token) < MIN_ENV_SESSION_TOKEN_LENGTH:  # senha escolhida pelo humano (lab local): curta é aceita
            raise ValueError(
                f"SESSION_TOKEN curto (mínimo {MIN_ENV_SESSION_TOKEN_LENGTH} caracteres). "
                "Escolha uma senha sua, ou deixe vazio para a API gerar o token em data/.session-token"
            )
        return self

    @property
    def is_dev(self) -> bool:
        return self.BIBLO_ENV == "dev"


settings = Settings()  # type: ignore[call-arg]
