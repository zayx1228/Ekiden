import { crc32 } from "node:zlib";
import { fromBufferPromise } from "yauzl";

export const artifactLimit = 24 * 1024 * 1024;
const maxExpanded = 32 * 1024 * 1024;
const maxPart = 8 * 1024 * 1024;
const main = { pptx: "ppt/presentation.xml", xlsx: "xl/workbook.xml", docx: "word/document.xml" };
const xml = {
  pptx: /^ppt\/(?:(?:_rels\/)?presentation\.xml(?:\.rels)?|(?:slides\/(?:_rels\/)?slide|slideLayouts\/(?:_rels\/)?slideLayout|slideMasters\/(?:_rels\/)?slideMaster)\d+\.xml(?:\.rels)?|theme\/theme\d+\.xml)$/,
  xlsx: /^xl\/(?:workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/sheet\d+\.xml)$/,
  docx: /^word\/(?:document\.xml|_rels\/document\.xml\.rels)$/,
};
const image = /^(?:ppt|word)\/media\/[\w.-]{1,140}\.(png|jpe?g|webp)$/i;

// Never extract to disk. Ignore macros, embedded packages and resources outside the document.
async function readPackage(
  format: keyof typeof main,
  bytes: Buffer,
  imageSignature: (mime: string, bytes: Buffer) => boolean,
  preserve?: Record<string, Uint8Array>,
  consume?: (bytes: number) => void,
): Promise<Record<string, string>> {
  const zip = await fromBufferPromise(bytes, {
    lazyEntries: true,
    strictFileNames: true,
    validateEntrySizes: true,
  });
  const parts: Record<string, string> = Object.create(null);
  const reject = (): never => {
    throw new Error("Invalid or oversized document");
  };
  const deadline = Date.now() + 8000;
  let count = 0,
    expanded = 0,
    tags = 0;
  try {
    if (zip.entryCount > 4096) reject();
    for await (const entry of zip.eachEntry()) {
      if (Date.now() > deadline || ++count > 4096) reject();
      const key = entry.fileName;
      const ext = key.startsWith(main[format].split("/")[0] + "/")
        ? image.exec(key)?.[1]?.toLowerCase()
        : undefined;
      const needed = !!ext || xml[format].test(key);
      if (!needed && !preserve) continue;
      if (
        preserve &&
        (Object.hasOwn(preserve, key) ||
          /(?:^|\/)(?:\.{1,2}|__proto__|constructor|prototype)(?:\/|$)|[:\\\0]|^_xmlsignatures\/|vbaproject\.bin/i.test(
            key,
          ))
      )
        reject();
      if (
        Object.hasOwn(parts, key) ||
        entry.isEncrypted() ||
        entry.uncompressedSize > maxPart ||
        expanded + entry.uncompressedSize > maxExpanded ||
        ((entry.externalFileAttributes >>> 16) & 0xf000) === 0xa000
      )
        reject();
      consume?.(entry.uncompressedSize);
      const stream = await zip.openReadStreamPromise(entry);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of stream) {
        size += chunk.length;
        expanded += chunk.length;
        if (
          size > maxPart ||
          expanded > maxExpanded ||
          size > entry.uncompressedSize ||
          Date.now() > deadline
        )
          reject();
        chunks.push(chunk);
      }
      const data = Buffer.concat(chunks);
      if (data.length !== entry.uncompressedSize || crc32(data) !== entry.crc32) reject();
      if (preserve) preserve[key] = data;
      if (!needed) continue;
      if (ext) {
        const type = "image/" + (ext === "jpg" ? "jpeg" : ext);
        if (imageSignature(type, data))
          parts[key] = "data:" + type + ";base64," + data.toString("base64");
        continue;
      }
      const value = new TextDecoder("utf-8", { fatal: true }).decode(data);
      if (/<!\s*(?:doctype|entity)|<\?xml-stylesheet|\0/i.test(value)) reject();
      for (let i = value.indexOf("<"); i >= 0; i = value.indexOf("<", i + 1))
        if (++tags > 600000) reject();
      parts[key] = value;
    }
    if (!parts[main[format]]) reject();
    return parts;
  } finally {
    zip.close();
  }
}

export function officeParts(
  format: keyof typeof main,
  bytes: Buffer,
  imageSignature: (mime: string, bytes: Buffer) => boolean,
  consume?: (bytes: number) => void,
) {
  return readPackage(format, bytes, imageSignature, undefined, consume);
}

/** Repack only if every entry passed the byte, path and checksum limits. */
export async function editablePresentation(bytes: Buffer, consume?: (bytes: number) => void) {
  const entries: Record<string, Uint8Array> = Object.create(null);
  const parts = await readPackage("pptx", bytes, () => false, entries, consume);
  return { parts, entries };
}
