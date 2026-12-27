/// <reference lib="dom" />

import { t } from "../i18n.js";
import { errorMessage } from "./ui-text.js";

export interface UnsavedCloseTarget {
  root: string;
  path: string;
}

export interface UnsavedCloseElements {
  dialog: HTMLDialogElement;
  path: HTMLElement;
  error: HTMLElement;
  save: HTMLButtonElement;
  discard: HTMLButtonElement;
  cancel: HTMLButtonElement;
}

export interface UnsavedCloseActions {
  /** Saves the captured target using the existing revision-checked path. Throw on failure. */
  save(target: UnsavedCloseTarget): Promise<void>;
  /** Closes the target tab after its save succeeded. */
  closeSaved(target: UnsavedCloseTarget): void;
  /** Explicitly discards the target draft and closes only that tab. */
  discard(target: UnsavedCloseTarget): void;
  /** Restores editing focus after cancelling without changing the draft or selection. */
  restoreFocus?(target: UnsavedCloseTarget): void;
}

export class UnsavedCloseController {
  private pending:
    | {
        target: UnsavedCloseTarget;
        generation: number;
      }
    | undefined;
  private generation = 0;
  private saving = false;
  private composing = false;

  constructor(
    private readonly elements: UnsavedCloseElements,
    private readonly actions: UnsavedCloseActions,
  ) {
    const { dialog, save, discard, cancel } = elements;
    dialog.addEventListener("cancel", (event) => {
      event.preventDefault();
      if (this.composing || this.saving) return;
      this.cancel();
    });
    const onCompositionStart = () => {
      this.composing = true;
    };
    const onCompositionEnd = () => {
      this.composing = false;
    };
    dialog.addEventListener("compositionstart", onCompositionStart);
    dialog.addEventListener("compositionend", onCompositionEnd);
    document.addEventListener("compositionstart", onCompositionStart);
    document.addEventListener("compositionend", onCompositionEnd);
    const onKeyDown = (event: KeyboardEvent) => {
      if (!this.pending || !dialog.open) return;
      if (this.isComposingEvent(event)) {
        if (event.key === "Escape" || event.key === "Enter" || event.key === " ") {
          event.preventDefault();
        }
        return;
      }
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (this.saving) return;
      this.cancel();
    };
    dialog.addEventListener("keydown", onKeyDown);
    document.addEventListener("keydown", onKeyDown);
    save.addEventListener("keydown", onKeyDown);
    const preventDiscardKey = (event: KeyboardEvent) => {
      if (event.key === "Enter" || event.key === " ") event.preventDefault();
    };
    discard.addEventListener("keydown", onKeyDown);
    discard.addEventListener("keydown", preventDiscardKey);
    discard.addEventListener("keyup", preventDiscardKey);
    cancel.addEventListener("keydown", onKeyDown);
    save.addEventListener("click", () => void this.saveAndClose());
    discard.addEventListener("click", (event) => {
      // Keyboard activation and HTMLElement.click() have no pointer click count.
      if (event.detail > 0) this.discard();
    });
    cancel.addEventListener("click", () => this.cancel());
  }

  get open() {
    return !!this.pending && this.elements.dialog.open;
  }

  get target() {
    return this.pending?.target;
  }

  request(target: UnsavedCloseTarget): boolean {
    if (this.pending || this.elements.dialog.open || this.saving) return false;
    this.generation++;
    this.pending = { target: { ...target }, generation: this.generation };
    this.composing = false;
    this.saving = false;
    this.elements.path.textContent = target.path;
    this.clearError();
    this.setBusy(false);
    this.elements.dialog.showModal();
    this.elements.cancel.focus();
    return true;
  }

  cancel(): boolean {
    if (!this.pending || !this.elements.dialog.open) return false;
    if (this.saving || this.composing) return false;
    const target = this.pending.target;
    this.closeDialog();
    this.actions.restoreFocus?.(target);
    return true;
  }

  reset() {
    if (this.pending || this.elements.dialog.open || this.saving || this.composing) {
      this.closeDialog();
    }
  }

  private discard() {
    if (!this.pending || !this.elements.dialog.open || this.saving || this.composing) return;
    const target = this.pending.target;
    this.closeDialog();
    this.actions.discard(target);
  }

  private async saveAndClose() {
    if (!this.pending || !this.elements.dialog.open || this.saving || this.composing) return;
    const pending = this.pending;
    this.saving = true;
    this.clearError();
    this.setBusy(true);
    try {
      await this.actions.save(pending.target);
    } catch (error) {
      if (this.pending !== pending || this.generation !== pending.generation) return;
      this.saving = false;
      this.setBusy(false);
      this.showError(errorMessage(error));
      this.elements.save.focus();
      return;
    }
    if (this.pending !== pending || this.generation !== pending.generation) return;
    this.closeDialog();
    this.actions.closeSaved(pending.target);
  }

  private closeDialog() {
    this.generation++;
    this.pending = undefined;
    this.saving = false;
    this.composing = false;
    this.setBusy(false);
    this.clearError();
    this.elements.path.textContent = "";
    if (this.elements.dialog.open) this.elements.dialog.close();
  }

  private setBusy(busy: boolean) {
    this.elements.save.disabled = busy;
    this.elements.discard.disabled = busy;
    this.elements.cancel.disabled = busy;
    this.elements.save.textContent = busy ? t("正在保存…") : t("保存并关闭");
  }

  private showError(text: string) {
    this.elements.error.textContent = text;
    this.elements.error.hidden = false;
  }

  private clearError() {
    this.elements.error.textContent = "";
    this.elements.error.hidden = true;
  }

  private isComposingEvent(event: KeyboardEvent) {
    return this.composing || event.isComposing || event.keyCode === 229;
  }
}
