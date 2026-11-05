"""Token de sessão gerado sozinho (KB-T09, spec FEAT_BIBLO_CONHECIMENTO_NO_BANCO § "Decisão do humano sobre o token", B8/B9).

Só stdlib: ``app.config`` importa este módulo, então ele não pode importar ``settings``.

Regras:
- o arquivo (padrão ``/data/.session-token``) guarda uma linha com o token; modo 0600, dono = usuário do processo;
- criação atômica e sem sobrescrever: grava um temporário 0600 no mesmo diretório e o publica com ``os.link`` (falha se
  o destino já existe); quem perde a corrida descarta o seu temporário e lê o do vencedor. Assim todos os boots e
  workers concorrentes convergem para o mesmo valor, e ninguém lê um arquivo pela metade;
- arquivo existente com permissão larga é corrigido para 0600 (se for nosso) ou recusado; curto demais é recusado;
- o valor nunca entra em log, exceção ou repr: só o caminho.
"""

from __future__ import annotations

import errno
import logging
import os
import secrets
import stat
import time
from pathlib import Path

log = logging.getLogger("biblo.bootstrap")

MIN_LENGTH = 32
_READ_RETRIES = 40  # só no fallback sem link(): o criador ainda pode estar gravando
_READ_RETRY_SECONDS = 0.05


class SessionTokenFileError(RuntimeError):
    """Arquivo de token inutilizável. A mensagem cita o caminho e o motivo, nunca o conteúdo."""


def _read(path: Path, min_length: int) -> str | None:
    """Lê e valida. None se não existe. Corrige a permissão larga quando o arquivo é do próprio processo."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except FileNotFoundError:
        return None
    except OSError as exc:  # inclui ELOOP (link simbólico)
        raise SessionTokenFileError(f"{path}: não foi possível abrir o arquivo do token ({exc.strerror}).") from None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise SessionTokenFileError(f"{path}: não é um arquivo comum.")
        if st.st_mode & 0o077:
            if st.st_uid != os.geteuid():
                raise SessionTokenFileError(
                    f"{path}: permissão larga ({stat.S_IMODE(st.st_mode):04o}) e dono diferente do processo; "
                    "ajuste para 0600 no host ou apague o arquivo para gerar outro token."
                )
            os.fchmod(fd, 0o600)
            log.warning("O arquivo do token de sessão (%s) tinha permissão larga e foi corrigido para 0600.", path)
        with os.fdopen(os.dup(fd), "r", encoding="utf-8") as fh:
            value = fh.read().strip()
    finally:
        os.close(fd)
    if len(value) < min_length:
        raise SessionTokenFileError(
            f"{path}: token curto demais (mínimo {min_length} caracteres). Apague o arquivo para gerar outro."
        )
    return value


def _read_waiting(path: Path, min_length: int) -> str | None:
    for _ in range(_READ_RETRIES):
        try:
            return _read(path, min_length)
        except SessionTokenFileError as exc:
            if "curto demais" not in str(exc):
                raise
            time.sleep(_READ_RETRY_SECONDS)  # pode ser o vencedor da corrida ainda gravando
    return _read(path, min_length)


_NO_LINK_ERRNOS = {errno.EPERM, errno.ENOTSUP, errno.EOPNOTSUPP, errno.EXDEV, errno.ENOSYS}


def _create_exclusive(path: Path, value: str) -> bool:
    """Fallback sem link(): cria o destino direto com O_EXCL (0600). Quem perde a corrida recebe False e lê o vencedor
    (``_read_waiting`` espera enquanto o vencedor ainda grava). Se a gravação falhar, o destino parcial é removido."""
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    except FileExistsError:
        return False
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            os.fchmod(fh.fileno(), 0o600)
            fh.write(value + "\n")
            fh.flush()
            os.fsync(fh.fileno())
    except BaseException:
        try:
            os.unlink(path)
        except FileNotFoundError:
            pass
        raise
    return True


def write_secret_atomic(path: Path, value: str, *, replace: bool) -> bool:
    """Grava ``value`` + quebra de linha em ``path`` com modo 0600, de forma atômica.

    ``replace=False``: não sobrescreve (devolve False se já existe). ``replace=True``: troca atomicamente (os.replace).
    """
    tmp = path.parent / f".{path.name}.{secrets.token_hex(6)}.tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            os.fchmod(fh.fileno(), 0o600)  # independe do umask
            fh.write(value + "\n")
            fh.flush()
            os.fsync(fh.fileno())
        if replace:
            os.replace(tmp, path)
            return True
        try:
            os.link(tmp, path)
        except FileExistsError:
            return False
        except OSError as exc:
            if exc.errno not in _NO_LINK_ERRNOS:
                raise
            return _create_exclusive(path, value)  # sistema de arquivos sem link() (ex.: 9p/drvfs)
        return True
    finally:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass


def load_or_create_session_token(path: Path, min_length: int = MIN_LENGTH) -> str:
    """Devolve o token do arquivo, gerando-o (``secrets.token_urlsafe(32)``) se ainda não existir."""
    path = Path(path)
    existing = _read(path, min_length)
    if existing is not None:
        return existing
    path.parent.mkdir(parents=True, exist_ok=True)
    candidate = secrets.token_urlsafe(32)
    try:
        created = write_secret_atomic(path, candidate, replace=False)
    except OSError as exc:
        raise SessionTokenFileError(
            f"{path}: não foi possível criar o arquivo do token ({exc.strerror}). "
            "O diretório precisa existir e pertencer ao usuário do container (1000:1000)."
        ) from None
    if created:
        log.warning("Token de sessão gerado e gravado em %s (modo 0600). Leia-o desse arquivo para entrar no Biblo.", path)
        return candidate
    value = _read_waiting(path, min_length)
    if value is None:  # sumiu entre o link falho e a leitura: tenta de novo uma vez
        return load_or_create_session_token(path, min_length)
    return value
