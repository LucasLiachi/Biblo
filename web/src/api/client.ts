import type { ChatMessage, Citation, IndexStatus, LLMSettings, LLMSettingsInput } from "../types";

import { ApiError, ConflictError } from "./errorsLegacy";
import { createPathApi } from "./pathApi";
import { apiV1 } from "./v1/instance";

export { ApiError, ConflictError };

const BASE = "/api";

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const res = await fetch(`${BASE}${path}`, { credentials: "same-origin", ...init });
  if (!res.ok) {
    let detail: unknown = res.statusText;
    try {
      detail = (await res.clone().json()).detail;
    } catch {
      /* corpo não-JSON */
    }
    // 422 do FastAPI: lista de erros de validação; mostra só as mensagens.
    const message =
      typeof detail === "string"
        ? detail
        : Array.isArray(detail)
          ? detail.map((d: { msg?: string }) => (d.msg ?? "").replace(/^Value error, /, "")).join("; ")
          : `Erro ${res.status}`;
    throw new ApiError(res.status, message, detail);
  }
  return res;
}

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export const api = {
  ...createPathApi(apiV1),

  async models(): Promise<string[]> {
    return (await (await request("/models")).json()).models;
  },

  async llmSettings(): Promise<LLMSettings> {
    return (await request("/settings/llm")).json();
  },

  async saveLLMSettings(input: LLMSettingsInput): Promise<LLMSettings> {
    return (await request("/settings/llm", { ...json(input), method: "PUT" })).json();
  },

  /** Testa endereço e token sem salvar; devolve os modelos de chat e de embedding disponíveis. */
  async testLLMSettings(input: LLMSettingsInput): Promise<{ models: string[]; embedding_models: string[] }> {
    return (await request("/settings/llm/test", json(input))).json();
  },

  /** Gera um vetor de teste com a configuração de embeddings informada; devolve a dimensão. */
  async testEmbeddings(input: LLMSettingsInput): Promise<number> {
    return (await (await request("/settings/embeddings/test", json(input))).json()).dimensions;
  },

  async indexStatus(): Promise<IndexStatus> {
    return (await request("/index/status")).json();
  },

  async rebuildIndex(): Promise<void> {
    await request("/index/rebuild", json({}));
  },

  /** Chat RAG via SSE: citations → token* → (error) → done. */
  async streamChat(
    model: string,
    messages: Pick<ChatMessage, "role" | "content">[],
    handlers: {
      onCitations: (citations: Citation[], mode: "hybrid" | "text") => void;
      onToken: (token: string) => void;
      onError: (message: string) => void;
    },
    signal: AbortSignal,
    library?: string,
  ): Promise<void> {
    const res = await request("/chat/stream", { ...json({ model, messages, library: library || null }), signal });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event = /^event: (.+)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (!event || data === undefined) continue;
        const payload = JSON.parse(data);
        if (event === "citations") handlers.onCitations(payload.citations, payload.mode);
        else if (event === "token") handlers.onToken(payload.t);
        else if (event === "error") handlers.onError(payload.message);
        else if (event === "done") return;
      }
    }
  },
};
