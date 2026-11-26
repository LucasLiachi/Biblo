import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const query = vi.hoisted(() => vi.fn());
vi.mock("../api/v1/instance", () => ({ apiV1: { search: { query } } }));

import { CommandPalette } from "./CommandPalette";

afterEach(() => {
  cleanup();
  query.mockReset();
});

const noop = () => undefined;

describe("KB-T11 — busca da paleta sobre as notas (apiV1.search)", () => {
  it("lista as notas de `items` e abre a escolhida pelo id", async () => {
    query.mockResolvedValue({
      mode: "text",
      total: 1,
      items: [{ id: "nota-1", title: "Gateway", snippet: "o roteador zeppelin" }],
    });
    const onOpenNote = vi.fn();
    render(
      <CommandPalette
        entries={[]}
        onClose={noop}
        onOpenPath={noop}
        onOpenNote={onOpenNote}
        onNewNote={noop}
        onNewLibrary={noop}
        onToggleTheme={noop}
      />,
    );
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "zeppelin" } });
    const item = await screen.findByText("Gateway", undefined, { timeout: 2000 });
    expect(query).toHaveBeenCalledWith({ q: "zeppelin", limit: 8, mode: "hybrid" });
    expect(screen.getByText(/roteador zeppelin/)).toBeTruthy();
    fireEvent.click(item);
    expect(onOpenNote).toHaveBeenCalledWith("nota-1");
  });
});
