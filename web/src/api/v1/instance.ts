import { createApiV1 } from "./client";

/**
 * Cliente v1 compartilhado pelo App (um só, para que o logout possa esquecer a sessão conferida com `reset()`).
 * Testes de outras telas continuam criando o seu com `createApiV1({ fetch })`.
 */
export const apiV1 = createApiV1();
