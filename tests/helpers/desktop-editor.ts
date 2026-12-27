import type { EditorState } from "@codemirror/state";
import type { ViewUpdate } from "@codemirror/view";
import type * as CodeMirrorModule from "codemirror";
import { vi } from "vitest";

interface FakeEditorView {
  state: EditorState;
  destroyed: boolean;
  focusCount: number;
  edit(text: string): void;
  select(position: number): void;
}

const editors = vi.hoisted(() => [] as FakeEditorView[]);

vi.mock("codemirror", async (importOriginal) => {
  const actual = await importOriginal<typeof CodeMirrorModule>();
  class MockEditorView {
    static readonly contentAttributes = actual.EditorView.contentAttributes;
    static readonly editable = actual.EditorView.editable;
    static readonly updateListener = actual.EditorView.updateListener;
    state: EditorState;
    readonly parent: unknown;
    destroyed = false;
    focusCount = 0;

    constructor(config: { state: EditorState; parent?: unknown }) {
      this.state = config.state;
      this.parent = config.parent;
      editors.push(this);
    }

    scrollSnapshot() {
      return {};
    }

    destroy() {
      this.destroyed = true;
    }

    focus() {
      this.focusCount++;
    }

    private notify(update: ViewUpdate) {
      for (const listener of this.state.facet(MockEditorView.updateListener)) listener(update);
    }

    edit(text: string) {
      const transaction = this.state.update({
        changes: { from: 0, to: this.state.doc.length, insert: text },
      });
      this.state = transaction.state;
      this.notify({
        state: this.state,
        docChanged: true,
        selectionSet: false,
      } as unknown as ViewUpdate);
    }

    select(position: number) {
      const transaction = this.state.update({ selection: { anchor: position } });
      this.state = transaction.state;
      this.notify({
        state: this.state,
        docChanged: false,
        selectionSet: true,
      } as unknown as ViewUpdate);
    }
  }
  return { ...actual, EditorView: MockEditorView };
});

export function fakeViews() {
  return editors;
}
