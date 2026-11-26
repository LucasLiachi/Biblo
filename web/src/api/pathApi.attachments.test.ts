import { describe, expect, it, vi } from "vitest";

import { createApiV1, createMockApi, FIXTURE_IDS } from "./v1";
import { createPathApi } from "./pathApi";

describe("árvore com muitos anexos", () => {
  it("pagina a listagem de anexos até a última página", async () => {
    const api = createApiV1({ fetch: createMockApi().fetch });
    const real = api.attachments.list;
    const list = vi.fn(async (query: Parameters<typeof real>[0] = {}) => {
      const page = await real(query);
      return query.offset === 0 && query.library_id === FIXTURE_IDS.secondBrain
        ? Array.from({ length: query.limit ?? 0 }, (_, i) => ({ ...page[0], id: `pg-${i}`, name: `pg-${i}.png` }))
        : page;
    });
    api.attachments.list = list;
    await createPathApi(api).tree();
    const calls = list.mock.calls.filter(([q]) => q?.library_id === FIXTURE_IDS.secondBrain).map(([q]) => q?.offset);
    expect(calls).toEqual([0, 1000]);
  });
});
