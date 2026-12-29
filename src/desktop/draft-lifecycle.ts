export interface DraftTarget {
  root: string;
  id: string;
}

type SaveDraft = (
  root: string,
  id: string,
  draft: string,
  afterSend: { origin: string; expected: string },
) => Promise<void>;

function keyOf(root: string, id: string) {
  return root + "\n" + id;
}

/** Serializes composer draft writes per target so a later flush waits for the
 * real write instead of trusting an optimistic cache entry. */
export class DraftWriteQueue {
  private readonly writes = new Map<string, Promise<void>>();

  async wait(root: string, id: string): Promise<void> {
    const key = keyOf(root, id);
    for (;;) {
      const pending = this.writes.get(key);
      if (!pending) return;
      // Waiting only drains the queue; a failed write belongs to the caller
      // that initiated it, not to every later waiter.
      await pending.catch(() => {});
    }
  }

  async write(
    target: DraftTarget,
    needed: () => boolean,
    save: () => Promise<void>,
  ): Promise<void> {
    const key = keyOf(target.root, target.id);
    for (;;) {
      const pending = this.writes.get(key);
      if (pending) {
        // Do not propagate an earlier caller's failure (for example a send
        // whose draft save must block submission) to a concurrent navigation
        // flush; wait for the queue to drain, then check whether our own save
        // is still needed.
        await pending.catch(() => {});
        continue;
      }
      if (!needed()) return;
      const run = (async () => {
        await save();
      })();
      this.writes.set(key, run);
      try {
        await run;
      } finally {
        if (this.writes.get(key) === run) this.writes.delete(key);
      }
      return;
    }
  }
}

export interface SettleSubmittedDraft {
  projectRoot: string;
  origin: string;
  key: string;
  persisted: () => string;
  submitted: string;
  local: string;
  /** A live message does not start a run, so it must retire its own draft. */
  clearSubmitted?: boolean;
  wait: (root: string, id: string) => Promise<void>;
  save: SaveDraft;
}

/** After a send creates its run, drain old-target writes, retire a new-chat
 * draft id, and move any edit made during the send onto the real chat. */
export async function settleSubmittedDraft(
  input: SettleSubmittedDraft,
): Promise<{ edited: boolean }> {
  const edited = input.local !== input.submitted;
  await input.wait(input.projectRoot, input.origin);
  if (edited || input.clearSubmitted)
    await input.save(input.projectRoot, input.key, edited ? input.local : "", {
      origin: input.origin,
      expected: edited ? input.persisted() : input.submitted,
    });
  return { edited };
}
