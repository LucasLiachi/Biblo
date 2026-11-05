import type { NoteRevision } from "./types";

/** Erro base da API v1. `detail` é o `detail` cru do FastAPI (texto, objeto ou lista). */
export class ApiV1Error extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly detail?: unknown,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

/** 401: sem sessão, sessão expirada ou token revogado (a renovação da sessão já foi tentada). */
export class UnauthorizedError extends ApiV1Error {
  constructor(message = "Sessão inválida.", detail?: unknown) {
    super(401, message, detail);
  }
}

/** 403: o escopo não permite a operação (ex.: `publicar` tentando mover). */
export class ForbiddenError extends ApiV1Error {
  constructor(message = "Operação não permitida.", detail?: unknown) {
    super(403, message, detail);
  }
}

export class NotFoundError extends ApiV1Error {
  constructor(message = "Não encontrado.", detail?: unknown) {
    super(404, message, detail);
  }
}

/**
 * 409: o `If-Match` não bate com a revisão atual. `current` é a revisão atual da nota
 * (o que o `ConflictModal` mostra como "deles"); nula em conflitos sem nota (ex.: pasta repetida).
 */
export class ConflictError extends ApiV1Error {
  constructor(
    message: string,
    public readonly current: NoteRevision | null,
    public readonly sentRevision: number | null = null,
    detail?: unknown,
  ) {
    super(409, message, detail);
  }
}

/** 413: anexo acima do limite (K1: 50 MB). */
export class PayloadTooLargeError extends ApiV1Error {
  constructor(message = "Arquivo acima de 50 MB.", detail?: unknown) {
    super(413, message, detail);
  }
}

export interface FieldError {
  /** Caminho do campo sem o prefixo `body`/`query`/`path`, unido por ponto (ex.: `frontmatter.tipo`). */
  field: string;
  message: string;
  type?: string;
}

/** 422: validação do schema ou do CONTRATO (área, subárea, slug, frontmatter). */
export class ValidationError extends ApiV1Error {
  constructor(
    message: string,
    public readonly fields: FieldError[],
    detail?: unknown,
  ) {
    super(422, message, detail);
  }

  /** Mensagem do primeiro erro do campo, para mostrar ao lado do input. */
  messageFor(field: string): string | undefined {
    return this.fields.find((f) => f.field === field)?.message;
  }
}

const LOC_PREFIXES = new Set(["body", "query", "path", "header", "form"]);

function cleanMsg(msg: unknown): string {
  return String(msg ?? "").replace(/^Value error, /, "");
}

export function parseFieldErrors(detail: unknown): FieldError[] {
  if (!Array.isArray(detail)) return [];
  return detail.map((d: { loc?: unknown[]; msg?: unknown; type?: unknown }) => {
    const loc = Array.isArray(d?.loc) ? [...d.loc] : [];
    if (loc.length > 1 && LOC_PREFIXES.has(String(loc[0]))) loc.shift();
    const out: FieldError = { field: loc.map(String).join("."), message: cleanMsg(d?.msg) };
    if (typeof d?.type === "string") out.type = d.type;
    return out;
  });
}

function messageOf(detail: unknown, status: number): string {
  if (typeof detail === "string" && detail) return detail;
  if (Array.isArray(detail)) return parseFieldErrors(detail).map((f) => f.message).join("; ") || `Erro ${status}`;
  if (detail && typeof detail === "object" && typeof (detail as { message?: unknown }).message === "string") {
    return (detail as { message: string }).message;
  }
  return `Erro ${status}`;
}

/** Converte uma resposta de erro no erro tipado certo. */
export async function errorFromResponse(res: Response, sentRevision: number | null = null): Promise<ApiV1Error> {
  let detail: unknown = undefined;
  try {
    detail = (await res.clone().json()).detail;
  } catch {
    /* corpo não-JSON */
  }
  const message = messageOf(detail, res.status);
  switch (res.status) {
    case 401:
      return new UnauthorizedError(message, detail);
    case 403:
      return new ForbiddenError(message, detail);
    case 404:
      return new NotFoundError(message, detail);
    case 409: {
      const current =
        detail && typeof detail === "object" && !Array.isArray(detail)
          ? ((detail as { current?: NoteRevision }).current ?? null)
          : null;
      return new ConflictError(message, current, sentRevision, detail);
    }
    case 413:
      return new PayloadTooLargeError(message, detail);
    case 422:
      return new ValidationError(message, parseFieldErrors(detail), detail);
    default:
      return new ApiV1Error(res.status, message, detail);
  }
}

/**
 * Alias para não confundir com o `ConflictError` do cliente de arquivos (`api/client.ts`, campos `theirs`/`theirsEtag`).
 * Prefira este nome em código que importa os dois clientes.
 */
export { ConflictError as ConflictErrorV1 };
