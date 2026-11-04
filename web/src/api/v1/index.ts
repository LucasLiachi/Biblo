/** API v1 do Biblo: cliente tipado, erros, tipos, fixtures e mock. Veja `README.md`. */
export { createApiV1, toQuery, type ApiV1, type ApiV1Options, type CallOptions } from "./client";
export * from "./errors";
export * from "./helpers";
export * from "./types";
export { createFixtures, FIXTURE_IDS, TAXONOMY, type Fixtures } from "./fixtures";
export { createMockApi, type FailureRule, type MockApi, type MockCall, type MockOptions } from "./mock";
