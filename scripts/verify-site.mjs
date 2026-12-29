import { readFileSync, readdirSync } from "node:fs";
import { join, posix as path, sep } from "node:path";
import { parse } from "parse5";

function* elements(node) {
  if (node.tagName) yield node;
  for (const child of node.childNodes ?? []) yield* elements(child);
}

/** Resolve every URL as the offline browser will. Enforce case even on Windows. */
export function verifySite(root) {
  const files = new Set(
    readdirSync(root, { recursive: true, encoding: "utf8" }).map((f) => f.replaceAll(sep, "/")),
  );
  const read = (file) => readFileSync(join(root, file), "utf8");
  const anchors = new Map();
  const links = [];
  const problems = [];
  for (const file of files) {
    if (file.endsWith(".css")) {
      for (const match of read(file).matchAll(/url\(["']?([^"')]+)/g)) links.push([file, match[1]]);
    }
    if (!file.endsWith(".html")) continue;
    const ids = new Set();
    anchors.set(file, ids);
    let headings = 0;
    for (const node of elements(parse(read(file)))) {
      const attrs = Object.fromEntries(node.attrs.map((a) => [a.name, a.value]));
      if (node.tagName === "h1") headings++;
      if (node.tagName === "img" && attrs.alt === undefined) problems.push(file + " · missing alt");
      if (attrs.id) {
        if (ids.has(attrs.id)) problems.push(file + " · duplicate ID " + attrs.id);
        ids.add(attrs.id);
      }
      if (node.tagName === "script" && attrs.src === undefined)
        problems.push(file + " · inline script");
      if (Object.keys(attrs).some((k) => k.startsWith("on") || k === "style"))
        problems.push(file + " · inline code");
      for (const attr of [
        "href",
        "src",
        "srcset",
        "data-original",
        "data-demo",
        "data-motion",
        "data-portrait",
      ]) {
        const url = attrs[attr];
        if (url === undefined) continue;
        if (node.tagName === "a" && attr === "href" && url.startsWith("https://")) continue;
        if (attr === "srcset") {
          // Local filenames never contain commas or whitespace. Check every
          // size and theme, including candidates this browser did not choose.
          const widths = new Set();
          for (const candidate of url.split(",")) {
            const match = /^(\S+?)(?:\s+([1-9]\d*)w)?$/.exec(candidate.trim());
            if (!match || widths.has(match[2])) {
              problems.push(file + " · invalid srcset " + candidate);
              continue;
            }
            widths.add(match[2]);
            links.push([file, match[1]]);
          }
        } else links.push([file, url]);
      }
      for (const kind of ["aria-controls", "aria-labelledby", "aria-describedby"]) {
        for (const id of attrs[kind]?.split(/\s+/) ?? []) links.push([file, "#" + id]);
      }
    }
    if (headings !== 1) problems.push(file + " · expected a single top-level heading");
  }
  for (const [file, url] of links) {
    const [target, hash] = decodeURIComponent(url).split("#");
    const dest = target ? path.join(path.dirname(file), target) : file;
    if (
      !url ||
      url === "#" ||
      /^(?:[a-z]+:|[/\\])/i.test(url) ||
      !files.has(dest) ||
      (hash && !anchors.get(dest)?.has(hash))
    )
      problems.push(file + " → " + url);
  }
  if (problems.length) throw Error("Broken or unsafe offline references\n" + problems.join("\n"));
  return anchors.size;
}
