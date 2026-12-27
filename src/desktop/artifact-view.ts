import { t } from "../i18n.js";
import type * as PdfRender from "./pdf-render.js";
import type { FilePreview } from "./contracts.js";
import { node } from "./elements.js";
import { wordDocument } from "./office-xml.js";
import { delimitedSheet, workbook, type Workbook } from "./sheet-data.js";
import { sheetView } from "./sheet-view.js";
import { slideDeck } from "./slides.js";
import { pageNavigation, unavailable, type ArtifactPosition } from "./artifact-navigation.js";

const pdfModule = "./pdf-render.js";
type Pdf = ReturnType<typeof PdfRender.pdfRenderer>;

function pdfView(host: HTMLElement, bytes: Uint8Array, location: ArtifactPosition) {
  const view = node("div");
  view.className = "artifact-view pdf-view";
  const scroll = node("div");
  scroll.className = "pdf-scroll";
  const footer = node("div");
  footer.className = "artifact-toolbar";
  view.append(scroll, footer);
  host.replaceChildren(view);
  let active: Pdf | undefined,
    alive = true,
    request = 0;
  let timeout: ReturnType<typeof setTimeout>;
  const dispose = () => {
    alive = false;
    clearTimeout(timeout);
    active?.dispose();
  };
  const fail = () => {
    if (!alive) return;
    dispose();
    host.replaceChildren(unavailable());
  };
  const pending = () => {
    clearTimeout(timeout);
    timeout = setTimeout(fail, 20000);
    scroll.replaceChildren(unavailable(t("正在读取文件…")));
  };
  pending();
  void (async () => {
    const { pdfRenderer } = (await import(pdfModule)) as typeof PdfRender;
    if (!alive) return;
    const pdf = pdfRenderer(bytes);
    active = pdf;
    const count = await pdf.ready;
    if (!alive) return;
    const show = (index: number) => {
      if (!alive || index < 0 || index >= count) return;
      const token = ++request;
      location.index = index;
      pending();
      footer.replaceChildren(node("span", t("静态预览")), pageNavigation(count, index, show));
      void pdf
        .paint(index)
        .then((canvas) => {
          if (!alive || token !== request || !canvas) return;
          clearTimeout(timeout);
          canvas.dataset.artifact = t("第 {0} 页", index + 1);
          canvas.ariaLabel = canvas.dataset.artifact;
          scroll.replaceChildren(canvas);
          scroll.scrollTop = 0;
        })
        .catch(() => {
          if (token === request) fail();
        });
    };
    show(Math.min(count - 1, location.index));
  })().catch(fail);
  return dispose;
}

function gridBook(file: FilePreview | undefined, path: string): Workbook | undefined {
  if (file?.kind === "office" && file.format === "xlsx") return workbook(file.parts);
  if (file?.kind === "text") {
    const name = path.split("/").at(-1)!;
    const data = delimitedSheet(file.text, /\.tsv$/i.test(path) ? "\t" : ",", name);
    return { names: [name], sheet: () => data };
  }
}

export function renderArtifact(
  host: HTMLElement,
  path: string,
  file: FilePreview,
  position: ArtifactPosition,
  previous?: FilePreview,
) {
  try {
    if (file.kind === "pdf") return pdfView(host, file.data, position);
    if (file.kind === "office" && file.format === "pptx")
      host.replaceChildren(slideDeck(file.parts, position));
    else if (file.kind === "office" && file.format === "docx")
      host.replaceChildren(wordDocument(file.parts));
    else {
      const book = gridBook(file, path);
      let before: Workbook | undefined;
      try {
        before = gridBook(previous, path);
      } catch {
        /* A malformed prior version must not prevent viewing the latest. */
      }
      host.replaceChildren(book ? sheetView(book, position, before) : unavailable());
    }
  } catch (error) {
    host.replaceChildren(unavailable(error instanceof Error ? error.message : undefined));
  }
  return undefined;
}

export function plainDocument(text: string) {
  const article = node("article");
  article.className = "document manuscript plain-text";
  const lines = text.split(/\r\n|\r|\n/);
  if (lines.length > 4000) article.textContent = text;
  else
    for (const [index, line] of lines.entries()) {
      const row = node("div", line || "\u00a0");
      row.dataset.paragraph = String(index + 1);
      article.append(row);
    }
  return article;
}
