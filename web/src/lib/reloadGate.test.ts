import { describe, expect, it } from "vitest";

import { createReloadGate } from "./reloadGate";

describe("createReloadGate: espera o reload() em andamento antes de trocar de nota", () => {
  it("settled() sem reload resolve na hora", async () => {
    await expect(createReloadGate().settled()).resolves.toBeUndefined();
  });

  it("settled() só resolve depois do reload, mesmo que ele rejeite", async () => {
    const gate = createReloadGate();
    let finish!: () => void;
    gate.track(new Promise<unknown>((r) => (finish = () => r("ok"))));
    let done = false;
    const waiting = gate.settled().then(() => (done = true));
    await Promise.resolve();
    expect(done).toBe(false);
    finish();
    await waiting;
    expect(done).toBe(true);

    gate.track(Promise.reject(new Error("rede")));
    await expect(gate.settled()).resolves.toBeUndefined();
  });

  it("um reload novo substitui o anterior", async () => {
    const gate = createReloadGate();
    let first!: () => void;
    gate.track(new Promise<unknown>((r) => (first = () => r(1))));
    gate.track(Promise.resolve(2));
    await gate.settled(); // não fica preso ao primeiro
    first();
  });
});
