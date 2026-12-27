import { vi } from "vitest";

/** Minimal DOM element stand-in shared by desktop cruise tests. */
export class FakeElement {
  readonly tagName: string;
  id = "";
  type = "";
  className = "";
  title = "";
  value = "";
  hidden = false;
  disabled = false;
  checked = false;
  open = false;
  textContent = "";
  ariaLabel = "";
  ariaInvalid = "";
  readonly dataset: Record<string, string | undefined> = {};
  setAttribute = vi.fn();
  getAttribute = vi.fn(() => null);
  removeAttribute = vi.fn();
  readonly children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  onclick: (() => void) | null = null;
  onchange: (() => void) | null = null;
  oninput: (() => void) | null = null;
  onkeydown: ((event: { key: string; preventDefault(): void }) => void) | null = null;
  onclose: (() => void) | null = null;
  focused = false;
  closest = vi.fn((_selector: string): FakeElement | null => null);

  constructor(tagName: string) {
    this.tagName = tagName.toLowerCase();
  }

  append(...nodes: FakeElement[]) {
    for (const child of nodes) {
      child.parentElement = this;
      this.children.push(child);
    }
  }

  replaceChildren(...nodes: FakeElement[]) {
    for (const child of this.children) child.parentElement = null;
    this.children.length = 0;
    this.append(...nodes);
  }

  querySelectorAll(selector: string): FakeElement[] {
    const results: FakeElement[] = [];
    const walk = (element: FakeElement) => {
      for (const child of element.children) {
        if (selector === "button" && child.tagName === "button") results.push(child);
        walk(child);
      }
    };
    walk(this);
    return results;
  }

  focus() {
    this.focused = true;
  }

  select() {
    this.focused = true;
  }

  showModal() {
    this.open = true;
  }

  close() {
    if (!this.open) return;
    this.open = false;
    this.onclose?.();
  }
}

/** Installs a fresh document with one element per id for a single test. */
export function installFakeDocument(elementIds: readonly string[]) {
  const elements = new Map<string, FakeElement>();
  for (const id of elementIds) elements.set(id, new FakeElement("div"));
  const document = {
    activeElement: null as FakeElement | null,
    documentElement: { style: {} },
    getElementById: (id: string) => elements.get(id) ?? null,
    createElement: (tag: string) => new FakeElement(tag),
  };
  vi.stubGlobal("document", document);
  return { elements };
}

/** Lets queued promise continuations settle without touching timers. */
export async function flush() {
  for (let index = 0; index < 20; index++) await Promise.resolve();
}
