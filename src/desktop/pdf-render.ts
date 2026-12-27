import { AnnotationMode, getDocument, PDFWorker, type RenderTask } from "pdfjs-dist";

const resourcesModule = "./pdf-resources.js";
class LocalPdfData {
  async fetch({ kind, filename }: { kind: string; filename: string }) {
    const { default: resources } = (await import(resourcesModule)) as {
      default: Record<string, string>;
    };
    const key = kind + "/" + filename;
    if (!Object.hasOwn(resources, key)) throw new Error("Missing local PDF resource");
    return Uint8Array.from(atob(resources[key]!), (c) => c.charCodeAt(0));
  }
}

// Loaded on demand. Only the supplied bytes enter a dedicated worker. Never
// mount scripting, form, annotation, attachment or link layers.
export function pdfRenderer(bytes: Uint8Array) {
  const port = new Worker(new URL("./pdf.worker.js", import.meta.url), { type: "module" });
  const worker = PDFWorker.create({ port });
  const loading = getDocument({
    data: bytes.slice(),
    worker,
    disableFontFace: true,
    useSystemFonts: true,
    isOffscreenCanvasSupported: false,
    useWasm: false,
    enableXfa: false,
    useWorkerFetch: false,
    BinaryDataFactory: LocalPdfData,
    disableWorkerRendering: true,
    maxImageSize: 16000000,
    canvasMaxAreaInBytes: 48000000,
  });
  let render: RenderTask | undefined;
  let request = 0,
    disposed = false;
  const ready = loading.promise.then((pdf) => pdf.numPages);
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    ++request;
    render?.cancel();
    void loading
      .destroy()
      .catch(() => {})
      .finally(() => {
        worker.destroy();
        port.terminate();
      });
    // Do not keep unresponsive decoders alive.
    setTimeout(() => port.terminate(), 1000);
  };
  return {
    ready,
    dispose,
    async paint(index: number) {
      const id = ++request;
      render?.cancel();
      const pdf = await loading.promise;
      const page = await pdf.getPage(index + 1);
      if (disposed || id !== request) return;
      const { width, height } = page.getViewport({ scale: 1 });
      if (!Number.isFinite(width + height) || width < 1 || height < 1)
        throw new Error("Invalid page bounds");
      const scale = Math.min(3, 2500 / width, 3400 / height);
      const viewport = page.getViewport({ scale });
      const canvas = document.createElement("canvas");
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      render = page.render({ canvas, viewport, annotationMode: AnnotationMode.DISABLE });
      try {
        await render.promise;
        if (!disposed && id === request) return canvas;
      } finally {
        page.cleanup();
      }
    },
  };
}
