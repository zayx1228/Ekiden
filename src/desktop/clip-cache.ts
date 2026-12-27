import { randomUUID } from "node:crypto";
import { mkdir, unlink, writeFile, lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { t } from "../i18n.js";
import { projectRevision } from "./project.js";
import type { ClipBounds, PreviewClip } from "./contracts.js";

const coordinate = z.int().min(0).max(32768);
const dimension = z.int().min(1).max(8192);
const bounds = z
  .strictObject({ x: coordinate, y: coordinate, width: dimension, height: dimension })
  .refine(({ width, height }) => width * height <= 8000000);
const percent = z.number().min(0).max(100);
export const clipInput = z.strictObject({
  root: z.string().min(1).max(4096),
  path: z.string().min(1).max(4096),
  revision: z.string().regex(/^[0-9a-f]{64}$/),
  bounds,
  page: z
    .string()
    .max(160)
    .refine((s) => !/\p{Cc}/u.test(s)),
  region: z
    .strictObject({ x: percent, y: percent, width: percent.positive(), height: percent.positive() })
    .refine((r) => r.x + r.width <= 100.01 && r.y + r.height <= 100.01),
});
export const clipRequests = z
  .array(z.strictObject({ id: z.uuid(), share: z.boolean() }))
  .min(1)
  .max(4)
  .refine((items) => new Set(items.map((i) => i.id)).size === items.length);

export function captureBounds(
  rect: ClipBounds,
  zoom: number,
  window: { width: number; height: number },
) {
  const x = Math.ceil(rect.x * zoom),
    y = Math.ceil(rect.y * zoom);
  const width = Math.floor((rect.x + rect.width) * zoom) - x;
  const height = Math.floor((rect.y + rect.height) * zoom) - y;
  if (!Number.isFinite(zoom) || zoom <= 0 || x + width > window.width || y + height > window.height)
    throw new Error(t("选区已移出视图，请重新框选。"));
  return bounds.parse({ x, y, width, height });
}

function header(input: PreviewClip, image?: string) {
  const { path, page, region, revision } = input;
  const box = [region.x, region.y, region.width, region.height].map((n) => n + "%").join(", ");
  return [
    t("圈改文件 {0}", JSON.stringify(path)) + (page ? " · " + JSON.stringify(page) : ""),
    "SHA-256 " + revision,
    t("相对于预览左上角的横坐标、纵坐标、宽度和高度为 {0}。", box),
    ...(image ? [t("选区截图仅供本轮读取，工具支持时请查看 {0}。", JSON.stringify(image))] : []),
  ].join("\n");
}

const expired = () => new Error(t("圈改预览已过期或文件已变化。请移除后重新框选。"));

async function cleanup(directory: string) {
  // Normally removed after the turn. Only reap our own abandoned crash remnants.
  const entries = await readdir(directory, { withFileTypes: true });
  for (const item of entries) {
    if (!item.isFile() || !/^clip-[a-f0-9-]{36}\.png$/.test(item.name)) continue;
    const file = join(directory, item.name);
    const stat = await lstat(file);
    if (stat.isFile() && Date.now() - stat.mtimeMs > 7 * 86400000) await unlink(file);
  }
}

// Renderer identifiers never carry a filesystem path or image bytes back into
// the main process. Only crops of this window can be attached to a turn.
export class ClipCache {
  private readonly items = new Map<string, { input: PreviewClip; image: Buffer }>();
  async capture(input: PreviewClip, read: (bounds: ClipBounds) => Promise<Buffer>) {
    const image = await read(input.bounds);
    if (
      image.length < 8 ||
      image.length > 3 * 1024 * 1024 ||
      image.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a"
    )
      throw new Error(t("选区截图不可用，请缩小范围重试。"));
    if (input.revision !== (await projectRevision(input.root, input.path))) throw expired();
    const id = randomUUID();
    if (this.items.size >= 24) this.items.delete(this.items.keys().next().value!);
    this.items.set(id, { input, image });
    return { id, src: "data:image/png;base64," + image.toString("base64") };
  }

  async prepare(root: string, directory: string, requests: z.infer<typeof clipRequests>) {
    const files: string[] = [];
    const release = async () => {
      await Promise.all(files.map((file) => unlink(file).catch(() => {})));
    };
    const lines: string[] = [];
    try {
      const folder = join(directory, "preview-clips");
      for (const { id, share } of requests) {
        const item = this.items.get(id);
        if (!item || item.input.root !== root) throw expired();
        const { input, image } = item;
        if (input.revision !== (await projectRevision(root, input.path).catch(() => undefined)))
          throw expired();
        let path: string | undefined;
        if (share) {
          if (!files.length) {
            await mkdir(folder, { recursive: true, mode: 0o700 });
            if (!(await lstat(folder)).isDirectory()) throw expired();
            void cleanup(folder).catch(() => {});
          }
          path = join(folder, "clip-" + randomUUID() + ".png");
          await writeFile(path, image, { flag: "wx", mode: 0o600 });
          files.push(path);
        }
        lines.push(header(input, path));
      }
      return {
        text: lines.join("\n\n"),
        release,
        consume: () => {
          for (const { id } of requests) this.items.delete(id);
        },
      };
    } catch (error) {
      await release();
      throw error;
    }
  }
}
