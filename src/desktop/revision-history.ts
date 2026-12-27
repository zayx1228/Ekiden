import type { FilePreview, ClipBounds } from "./contracts.js";
import type { ArtifactPosition } from "./artifact-navigation.js";

export interface RevisionMark {
  id: string;
  label: string;
  comment: string;
  region: ClipBounds;
  position: ArtifactPosition;
}

type Preview = Exclude<FilePreview, { kind: "unavailable" }>;
interface Record {
  file: Preview;
  bytes: number;
  marks: RevisionMark[];
}
function weight(file: Preview) {
  switch (file.kind) {
    case "text":
      return file.text.length * 2;
    case "image":
      return file.src.length * 2;
    case "pdf":
      return file.data.byteLength;
    case "office":
      return Object.values(file.parts).reduce((n, s) => n + 2 * s.length, 0);
  }
}

/** Only retain annotated originals, in this workspace and in memory. The
 * decoder limits each document independently, so one large baseline can
 * always be compared even when it fills the entire history budget. */
export class RevisionHistory {
  private readonly entries = new Map<string, Record>();
  add(path: string, file: Preview, mark: RevisionMark) {
    const last = this.entries.get(path);
    const marks = last?.file.revision === file.revision ? (last?.marks.slice(-3) ?? []) : [];
    marks.push(mark);
    const bytes = weight(file);
    this.entries.delete(path);
    let total = bytes;
    for (const item of this.entries.values()) total += item.bytes;
    for (const [key, item] of this.entries) {
      if (this.entries.size < 6 && total <= 64 * 1024 * 1024) break;
      total -= item.bytes;
      this.entries.delete(key);
    }
    this.entries.set(path, { file, marks, bytes });
  }
  discard(id: string) {
    for (const [key, item] of this.entries) {
      item.marks = item.marks.filter((mark) => mark.id !== id);
      if (!item.marks.length) this.entries.delete(key);
    }
  }
  before(path: string, current: string) {
    const entry = this.entries.get(path);
    if (entry?.file.revision && entry.file.revision !== current) return entry;
  }
  forget(path: string) {
    this.entries.delete(path);
  }
  clear() {
    this.entries.clear();
  }
}
