import { DOMParser, type Document, type Element } from "@xmldom/xmldom";
import { posix } from "node:path";
import { officeParts } from "./office-archive.js";

function invalid(): never {
  throw new Error("Invalid Office document");
}

function assertDocument(doc: Document): asserts doc is Document & { documentElement: Element } {
  if (!doc.documentElement || doc.doctype) invalid();
}

export function partXml(parts: Record<string, string>, path: string) {
  const text = parts[path];
  if (!text || /<!\s*(?:doctype|entity)|<\?xml-stylesheet|\0/i.test(text)) invalid();
  try {
    const doc = new DOMParser({
      onError(level, message) {
        // Office parts already passed fatal UTF-8 decoding. U+FFFD is valid
        // XML text, including after serialization of the &#xFFFD; entity.
        if (
          level === "warning" &&
          message === "Unicode replacement character detected, source encoding issues?"
        )
          return;
        invalid();
      },
    }).parseFromString(text, "application/xml");
    assertDocument(doc);
    return doc;
  } catch {
    // Parser diagnostics can contain user document content.
    return invalid();
  }
}
export function tags(root: Element | Document, localName: string) {
  return Array.from(root.getElementsByTagNameNS("*", localName));
}
/** Resolve local relationships once per workbook or presentation. Reject
 * duplicate IDs so a viewer and the updater cannot choose different parts. */
export function partResolver(parts: Record<string, string>, path: string) {
  const rels = partXml(
    parts,
    posix.join(posix.dirname(path), "_rels", posix.basename(path) + ".rels"),
  );
  const entries = new Map<string, Element>();
  for (const item of tags(rels, "Relationship")) {
    const id = item.getAttribute("Id");
    if (!id || entries.has(id)) invalid();
    entries.set(id, item);
  }
  return (id: string) => {
    const rel = entries.get(id);
    const target = rel?.getAttribute("Target");
    if (
      !target ||
      rel?.getAttribute("TargetMode") === "External" ||
      target.includes(":") ||
      target.includes("\\")
    )
      invalid();
    const name = posix.normalize(
      target.startsWith("/") ? target.slice(1) : posix.join(posix.dirname(path), target),
    );
    if (!Object.hasOwn(parts, name)) invalid();
    return name;
  };
}
export function slidePaths(parts: Record<string, string>) {
  const path = "ppt/presentation.xml";
  const pageIds = tags(partXml(parts, path), "sldId");
  if (!pageIds.length || pageIds.length > 512) invalid();
  const resolve = partResolver(parts, path);
  const pages = pageIds.map((el) => resolve(el.getAttribute("r:id") || invalid()));
  if (
    new Set(pages).size !== pages.length ||
    pages.some((name) => !/^ppt\/slides\/slide\d+\.xml$/.test(name))
  )
    invalid();
  return pages;
}
export async function coverText(data: Buffer) {
  const parts = await officeParts("pptx", data, () => false);
  const [first] = slidePaths(parts);
  if (!first) invalid();
  return tags(partXml(parts, first), "t")
    .map((el) => el.textContent)
    .join("")
    .trim();
}
