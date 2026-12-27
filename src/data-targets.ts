import { XMLSerializer } from "@xmldom/xmldom";
import { zipSync } from "fflate";
import { t } from "./i18n.js";
import { partXml, slidePaths, tags } from "./office-content.js";
import { artifactLimit, editablePresentation } from "./office-archive.js";
import { dataLiterals, literalValue } from "./data-literals.js";
import { hashData } from "./project-data.js";

export interface Fact {
  index: number;
  page: number;
  value: string;
  left: string;
  right: string;
}

function unsupported(): never {
  throw new Error(t("此格式暂不支持安全更新。"));
}

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Each fact addresses one literal in a single text run. The enclosing file
 * digest must also match. Never substitute a matching string globally. */
export async function dataTarget(path: string, bytes: Buffer, consume?: (bytes: number) => void) {
  const facts: Fact[] = [];
  const edits: { unit: number; start: number }[] = [];
  const units: { text: string; save: (next: string) => void }[] = [];
  const revision = hashData(bytes);
  const add = (
    page: number,
    text: string,
    save: (next: string) => void,
    literals: Iterable<{ value: string; start: number }> = dataLiterals(text),
  ) => {
    const unit = units.length;
    const first = facts.length;
    for (const { value, start } of literals) {
      if (facts.length >= 4000) unsupported();
      const end = start + value.length;
      facts.push({
        index: facts.length,
        page,
        value,
        left: text.slice(Math.max(0, start - 42), start),
        right: text.slice(end, end + 42),
      });
      edits.push({ unit, start });
    }
    if (facts.length > first) units.push({ text, save });
  };
  let serialize: () => Buffer;
  if (/\.md(?:own|x)?$|\.markdown$/i.test(path)) {
    if (bytes.length > 2 * 1024 * 1024) unsupported();
    const text = utf8.decode(bytes);
    if (text.includes("\0")) unsupported();
    const lines = text.split(/(\r\n|\r|\n)/);
    let fence: string | undefined;
    let metadata = /^\uFEFF?---\s*$/.test(lines[0] ?? "");
    for (let i = 0; i < lines.length; i += 2) {
      const line = lines[i]!;
      if (metadata) {
        if (i && /^(?:---|\.\.\.)\s*$/.test(line)) metadata = false;
        continue;
      }
      const marker = /^ {0,3}(\x60{3,}|~{3,})/.exec(line)?.[1];
      if (marker) {
        if (!fence) fence = marker;
        else if (marker.startsWith(fence)) fence = undefined;
        continue;
      }
      // Skip Markdown syntax that can contain executable code, URLs or IDs.
      if (fence || /^(?: {4}|\t|\s*\d+[.)]\s)|[\x60[\]<>\\]|:\/\/|^\s*\|?[-: ]+\|/.test(line))
        continue;
      add(i / 2 + 1, line, (next) => {
        lines[i] = next;
      });
    }
    serialize = () => Buffer.from(lines.join(""), "utf8");
  } else if (/\.pptx$/i.test(path)) {
    const { parts, entries } = await editablePresentation(bytes, consume);
    const pages = slidePaths(parts);
    // Do not retain a DOM for every slide. Only reparse the affected parts.
    const changed = new Map<string, Map<number, string>>();
    function saveText(name: string, position: number) {
      return (value: string) => {
        const updates = changed.get(name) ?? new Map<number, string>();
        updates.set(position, value);
        changed.set(name, updates);
      };
    }
    for (const [index, name] of pages.entries()) {
      const doc = partXml(parts, name);
      if (["false", "0"].includes(doc.documentElement.getAttribute("show") ?? "")) continue;
      const positions = new Map(tags(doc, "t").map((el, i) => [el, i]));
      for (const paragraph of tags(doc, "p")) {
        // Find the literal in the whole paragraph first. A number split
        // across runs (including empty runs and a separate percent sign)
        // has no safe single style to replace.
        const runs = tags(paragraph, "t").map((el) => ({ el, text: el.textContent ?? "" }));
        const tokens = dataLiterals(runs.map((run) => run.text).join(""));
        let token = tokens.next();
        let offset = 0;
        for (const { el, text } of runs) {
          if (token.done) break;
          const end = offset + text.length;
          const local = [];
          while (!token.done && token.value.start < end) {
            const { value, start } = token.value;
            if (start >= offset && start + value.length <= end)
              local.push({ value, start: start - offset });
            token = tokens.next();
          }
          offset = end;
          if (
            !local.length ||
            el.parentNode?.nodeName.split(":").pop() !== "r" ||
            el.childNodes.length !== 1 ||
            el.firstChild?.nodeType !== 3
          )
            continue;
          add(index + 1, text, saveText(name, positions.get(el)!), local);
        }
      }
    }
    serialize = () => {
      for (const [name, updates] of changed) {
        const doc = partXml(parts, name);
        const elements = tags(doc, "t");
        for (const [index, text] of updates) elements[index]!.textContent = text;
        entries[name] = Buffer.from(new XMLSerializer().serializeToString(doc));
      }
      const output = Buffer.from(zipSync(entries, { level: 1 }));
      if (output.length > artifactLimit) unsupported();
      return output;
    };
  } else unsupported();

  const replace = (changes: Map<number, string>) => {
    const affected = new Map<number, string>();
    for (const [index, next] of [...changes].sort(([a], [b]) => b - a)) {
      const fact = facts[index],
        edit = edits[index];
      if (!fact || !edit || !literalValue(next)) unsupported();
      const text = affected.get(edit.unit) ?? units[edit.unit]!.text;
      affected.set(
        edit.unit,
        text.slice(0, edit.start) + next + text.slice(edit.start + fact.value.length),
      );
    }
    for (const [id, text] of affected) units[id]!.save(text);
    return serialize();
  };
  return { revision, facts, replace };
}
