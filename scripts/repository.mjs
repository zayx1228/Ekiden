// Node 24 runs the same allowlist before tsc and in the packaged application.
export { repository, repositoryUrl } from "../src/repository.ts";
import { repositoryUrl } from "../src/repository.ts";

export function rewriteRepositoryLinks(text) {
  return text.replace(
    /https:\/\/github\.com\/zayx1228\/ekiden(?=\.git\b|[\s/)"'#?]|$)/gi,
    repositoryUrl,
  );
}
