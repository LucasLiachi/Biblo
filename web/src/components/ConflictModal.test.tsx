import { afterEach, describe, expect, it, vi } from "vitest";

import { createFixtures, FIXTURE_IDS, type NoteRevision } from "../api/v1";
import { cleanup, click, getByRole, queryByRole, render } from "../hooks/useSave.testkit";
import { NoteConflictModal } from "./ConflictModal";

afterEach(() => cleanup());

function revision(body: string): NoteRevision {
  const r = createFixtures().revisions.find((x) => x.note_id === FIXTURE_IDS.transformers)!;
  return { ...r, number: 9, author: "vegapunk", body };
}

describe("NoteConflictModal (409 da API v1)", () => {
  it("mostra a revisão atual e as diferenças linha a linha", () => {
    render(
      <NoteConflictModal
        mine={"# T\nlinha comum\nminha linha"}
        current={revision("# T\nlinha comum\nlinha do servidor")}
        onReload={() => {}}
        onOverwrite={() => {}}
        onClose={() => {}}
      />,
    );
    const dialog = getByRole("dialog", "Conflito de versões");
    expect(dialog.textContent).toContain("v9");
    const figure = dialog.querySelector("figure")!;
    expect(figure).toBeTruthy();
    expect(figure.querySelector("figcaption")?.textContent).toMatch(/Diferenças/);
    expect(dialog.querySelector("pre")?.hasAttribute("aria-label")).toBe(false);
    expect(dialog.textContent).toContain("vegapunk");
    const removed = dialog.querySelectorAll("del");
    const added = dialog.querySelectorAll("ins");
    expect([...removed].map((d) => d.textContent)).toEqual(["linha do servidor"]);
    expect([...added].map((d) => d.textContent)).toEqual(["minha linha"]);
  });

  it("o foco começa na opção segura e cada botão chama a escolha", () => {
    const onReload = vi.fn();
    const onOverwrite = vi.fn();
    const onClose = vi.fn();
    render(<NoteConflictModal mine="a" current={revision("b")} onReload={onReload} onOverwrite={onOverwrite} onClose={onClose} />);
    expect(document.activeElement).toBe(getByRole("button", "Decidir depois"));
    click(getByRole("button", "Recarregar a versão do servidor"));
    click(getByRole("button", "Manter a minha e salvar por cima"));
    click(getByRole("button", "Decidir depois"));
    expect([onReload.mock.calls.length, onOverwrite.mock.calls.length, onClose.mock.calls.length]).toEqual([1, 1, 1]);
  });

  it("no modo descartar, troca 'manter a minha' por 'descartar de novo'", () => {
    const onDiscardAgain = vi.fn();
    render(
      <NoteConflictModal mine="a" current={revision("b")} mode="descartar" onReload={() => {}} onOverwrite={() => {}} onDiscardAgain={onDiscardAgain} onClose={() => {}} />,
    );
    expect(queryByRole("button", "Manter a minha e salvar por cima")).toBeNull();
    click(getByRole("button", "Descartar de novo"));
    expect(onDiscardAgain).toHaveBeenCalledTimes(1);
  });

  it("sem a revisão atual no 409, avisa e ainda permite escolher", () => {
    render(<NoteConflictModal mine="a" current={null} onReload={() => {}} onOverwrite={() => {}} onClose={() => {}} />);
    expect(getByRole("dialog", "Conflito de versões").textContent).toMatch(/não enviou/);
    getByRole("button", "Manter a minha e salvar por cima");
  });
});
