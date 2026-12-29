/// <reference lib="dom" />

import { t } from "../i18n.js";
export const SENDING_TEXT = "发送中";
export const SENDING_LABEL = "发送中";
export const SENDING_TITLE = "消息发送中，请稍候";
export const SEND_IDLE_LABEL = "发送";
export const SEND_IDLE_TITLE = "发送 · Enter";
export const SEND_FAILED_PREFIX = "发送失败：";
export const SEND_FAILED_UNKNOWN = "发送失败，请稍后重试。";

export function sendFailureMessage(reason: string): string {
  const text = reason.trim();
  return text ? t(SEND_FAILED_PREFIX) + text : t(SEND_FAILED_UNKNOWN);
}

export interface ComposerKeyEvent {
  key: string;
  defaultPrevented?: boolean | undefined;
  altKey?: boolean | undefined;
  shiftKey?: boolean | undefined;
  ctrlKey?: boolean | undefined;
  metaKey?: boolean | undefined;
  isComposing?: boolean | undefined;
  keyCode?: number | undefined;
  preventDefault(): void;
}

/** Enter sends; Shift+Enter keeps the newline shortcut and IME composition
 * never submits a half-composed message. */
export function shouldSendOnEnter(
  event: ComposerKeyEvent,
  composing = false,
  modifier = false,
): boolean {
  if (event.defaultPrevented || event.key !== "Enter" || event.shiftKey || event.altKey)
    return false;
  if (modifier && !event.ctrlKey && !event.metaKey) return false;
  return !composing && !event.isComposing && event.keyCode !== 229;
}

export interface SendContext {
  session: string;
  workspace: string;
  selectionVersion: number;
}

export type SendContextStatus = "current" | "moved" | "left-workspace";

/** Classify a completion against the composer that started it: changing the
 * project must not touch the new project, and changing chat/draft must keep
 * the current input, status and error notice intact. */
export function sendContextStatus(started: SendContext, current: SendContext): SendContextStatus {
  if (started.workspace !== current.workspace) return "left-workspace";
  if (started.session !== current.session || started.selectionVersion !== current.selectionVersion)
    return "moved";
  return "current";
}

/** A new chat adopts the started conversation id; follow-ups stay on their
 * existing conversation. */
export function submittedSessionKey(
  origin: string,
  followUp: string | undefined,
  startedId: string,
): string {
  return followUp ? origin : startedId;
}

export interface SendTicket extends SendContext {
  readonly token: number;
  /** Renderer annotations used to reconnect controls after acceptance. */
  destination?: string | undefined;
  accepted?: boolean | undefined;
}

export interface ComposerSendElements {
  form: HTMLFormElement;
  input: HTMLTextAreaElement;
  send: HTMLButtonElement;
  status: HTMLElement;
}

export interface ComposerSendOptions {
  elements: ComposerSendElements;
  getSession(): string;
  getWorkspace(): string;
  getSelectionVersion(): number;
  canSubmit(): boolean;
  /** Return true when this draft needs a local preview instead of a send. */
  preview?(): boolean;
  requireModifier?(): boolean;
  onChange(): void;
  perform(ticket: SendTicket): Promise<void> | void;
  onFailure?(ticket: SendTicket, error: unknown, current: boolean): void;
  onSettled?(ticket: SendTicket): void;
}

/** Shared send protection for mouse clicks, form submits and keyboard Enter.
 * State is keyed by conversation/draft so a pending send blocks only its own
 * session, and late results cannot be applied to another view. */
export class ComposerSendController {
  private readonly active = new Map<string, SendTicket>();
  private composing = false;
  private generation = 0;

  constructor(private readonly options: ComposerSendOptions) {
    const { form, input, send } = options.elements;
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      this.request();
    });
    send.addEventListener("click", (event) => {
      if (send.disabled) return;
      event.preventDefault();
      this.request();
    });
    input.addEventListener("compositionstart", () => {
      this.composing = true;
    });
    input.addEventListener("compositionend", () => {
      this.composing = false;
    });
    input.addEventListener("blur", () => {
      this.composing = false;
    });
    input.addEventListener("keydown", (event) => {
      if (!shouldSendOnEnter(event, this.composing, options.requireModifier?.())) return;
      event.preventDefault();
      // Consume key repeat without inserting newlines or resending after a fast failure.
      if (!event.repeat) this.request();
    });
  }

  get isComposing() {
    return this.composing;
  }

  isSending(session = this.options.getSession()): boolean {
    return this.active.has(session);
  }

  context(): SendContext {
    return {
      session: this.options.getSession(),
      workspace: this.options.getWorkspace(),
      selectionVersion: this.options.getSelectionVersion(),
    };
  }

  isCurrent(ticket: SendTicket): boolean {
    const active = this.active.get(ticket.session);
    return (
      active?.token === ticket.token && sendContextStatus(ticket, this.context()) === "current"
    );
  }

  /** The single entry point used by click, submit and Enter. */
  request(): boolean {
    if (this.composing || !this.options.canSubmit()) return false;
    const context = this.context();
    if (!context.session || this.active.has(context.session)) return false;
    if (this.options.preview?.()) return true;
    const ticket: SendTicket = { ...context, token: ++this.generation };
    this.active.set(context.session, ticket);
    this.options.onChange();
    this.run(ticket);
    return true;
  }

  private run(ticket: SendTicket) {
    void (async () => {
      try {
        await this.options.perform(ticket);
      } catch (error) {
        this.options.onFailure?.(ticket, error, this.isCurrent(ticket));
      } finally {
        const active = this.active.get(ticket.session);
        if (active?.token === ticket.token) this.active.delete(ticket.session);
        this.options.onChange();
        this.options.onSettled?.(ticket);
      }
    })();
  }
}

export interface SendFeedbackElements {
  send: Pick<HTMLButtonElement, "title" | "dataset" | "setAttribute" | "removeAttribute">;
  status: Pick<HTMLElement, "hidden" | "textContent" | "dataset">;
}

/** Keep the Chinese sending status and the send control readable without
 * covering the composer textarea; idle hides the status and restores labels. */
export function applySendFeedback(
  elements: SendFeedbackElements,
  sending: boolean,
  idleTitle = t(SEND_IDLE_TITLE),
) {
  const { send, status } = elements;
  if (sending) {
    status.hidden = false;
    status.textContent = t(SENDING_TEXT);
    status.dataset.state = "sending";
    send.dataset.state = "sending";
    send.setAttribute("aria-busy", "true");
    send.setAttribute("aria-label", t(SENDING_LABEL));
    send.title = t(SENDING_TITLE);
    return;
  }
  status.hidden = true;
  status.textContent = "";
  status.dataset.state = "idle";
  send.dataset.state = "idle";
  send.removeAttribute("aria-busy");
  send.setAttribute("aria-label", t(SEND_IDLE_LABEL));
  send.title = idleTitle;
}
