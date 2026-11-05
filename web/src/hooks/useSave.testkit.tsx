/**
 * Utilitários de teste do ED-T02, sem `@testing-library/dom` (peer que não está no package.json):
 * `react-dom/client` + `act` do React, consultas por papel e nome acessível.
 */
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export { act };

const mounted: Array<{ root: Root; container: HTMLElement }> = [];

export function cleanup() {
  while (mounted.length) {
    const { root, container } = mounted.pop()!;
    act(() => root.unmount());
    container.remove();
  }
}

export function render(ui: ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => root.render(ui));
  const entry = { root, container };
  mounted.push(entry);
  return {
    container,
    rerender: (next: ReactElement) => act(() => root.render(next)),
    unmount: () => {
      const i = mounted.indexOf(entry);
      if (i < 0) return;
      mounted.splice(i, 1);
      act(() => root.unmount());
      container.remove();
    },
  };
}

export function renderHook<P, R>(hook: (props: P) => R, options: { initialProps: P }) {
  const result = { current: undefined as unknown as R };
  function Probe({ props }: { props: P }) {
    result.current = hook(props);
    return null;
  }
  const view = render(createElement(Probe, { props: options.initialProps }));
  return { result, rerender: (props: P) => view.rerender(createElement(Probe, { props })), unmount: view.unmount };
}

const IMPLICIT: Record<string, string> = { BUTTON: "button", TEXTAREA: "textbox", H2: "heading", H3: "heading", SECTION: "region" };

function roleOf(el: Element): string | null {
  const explicit = el.getAttribute("role");
  if (explicit) return explicit;
  if (el.tagName === "INPUT") {
    const type = (el as HTMLInputElement).type;
    return type === "checkbox" ? "checkbox" : type === "text" || !type ? "textbox" : null;
  }
  return IMPLICIT[el.tagName] ?? null;
}

/** Nome acessível simplificado: aria-label, aria-labelledby, <label> envolvente/for, ou texto. */
export function accessibleName(el: Element): string {
  const label = el.getAttribute("aria-label");
  if (label) return label;
  const by = el.getAttribute("aria-labelledby");
  if (by) return by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ").trim();
  if (el.id) {
    const forLabel = document.querySelector(`label[for="${el.id}"]`);
    if (forLabel) return forLabel.textContent?.trim() ?? "";
  }
  const wrap = el.closest("label");
  if (wrap && wrap !== el) return wrap.textContent?.trim() ?? "";
  return el.textContent?.replace(/\s+/g, " ").trim() ?? "";
}

export function queryAllByRole(role: string, name?: string | RegExp, scope: ParentNode = document.body): HTMLElement[] {
  return [...scope.querySelectorAll<HTMLElement>("*")].filter((el) => {
    if (roleOf(el) !== role) return false;
    if (name === undefined) return true;
    const n = accessibleName(el);
    return typeof name === "string" ? n === name : name.test(n);
  });
}

export function queryByRole(role: string, name?: string | RegExp, scope?: ParentNode): HTMLElement | null {
  return queryAllByRole(role, name, scope)[0] ?? null;
}

export function getByRole(role: string, name?: string | RegExp, scope?: ParentNode): HTMLElement {
  const found = queryAllByRole(role, name, scope);
  if (found.length !== 1) throw new Error(`Esperava 1 elemento ${role} "${String(name)}", achei ${found.length}`);
  return found[0];
}

export function click(el: HTMLElement) {
  act(() => {
    el.click();
  });
}

/** Troca o valor de um input/textarea controlado pelo React. */
export function type(el: HTMLElement, value: string) {
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

export function keydown(target: EventTarget, init: KeyboardEventInit) {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }));
  });
}
