import { t } from "../i18n.js";
import { blobData } from "../project-data.js";
import { historyFiles } from "./git-history.js";
import { artifactByteLimit, previewObject } from "./project.js";
import type { FilePreview } from "./contracts.js";

/** Open only regular blobs changed in the confirmed commit, even if the
 * current checkout has moved on. No checkout, filters, textconv or temp files. */
export async function committedArtifact(
  root: string,
  commit: string,
  path: string,
  signal: AbortSignal,
) {
  const item = (await historyFiles(root, { to: commit }, signal)).find(
    (change) => change.path === path,
  );
  if (!item || !["A", "M", "D"].includes(item.status))
    throw new Error(t("未找到对应提交里的文件。"));
  const load = async (id: string): Promise<FilePreview> => {
    return previewObject(path, await blobData(root, id, path, signal, artifactByteLimit(path)));
  };
  const result: { before?: FilePreview; after?: FilePreview } = {};
  if (item.status !== "D") result.after = await load(commit);
  if (item.status !== "A") result.before = await load(commit + "^1");
  return result;
}
