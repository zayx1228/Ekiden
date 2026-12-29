import { globSync, readFileSync, readdirSync } from "node:fs";
import { parse } from "yaml";
import { expect, it } from "vitest";
import { projects } from "../vitest.config.js";

const read = (file: string) => readFileSync(file, "utf8");
const checks = parse(read(".github/workflows/check.yml"));
const pipeline = parse(read(".github/workflows/build-desktop.yml"));
const desktop = parse(read(".github/workflows/desktop.yml"));

it("checks pushes and PRs on Linux and covers all platforms on release and manual runs", () => {
  expect(Object.keys(checks.on).sort()).toEqual([
    "pull_request",
    "push",
    "workflow_call",
    "workflow_dispatch",
  ]);
  expect(checks.on.push.branches).toEqual(["main", "codex/**", "release/**"]);
  expect(checks.on.pull_request.branches).toEqual(["main"]);
  expect(checks.jobs.linux.if).toBeUndefined();
  expect(checks.jobs.linux["runs-on"]).toMatch(/^ubuntu-/);
  expect(checks.jobs.verify.if).toBe(
    "github.event_name == 'workflow_dispatch' || github.event_name == 'schedule'",
  );
  const linux: { run?: string; id?: string; if?: string; with?: { name?: string } }[] =
    checks.jobs.linux.steps;
  expect(linux.filter((s) => !s.if).map((s) => s.run)).toEqual(
    expect.arrayContaining([
      "pnpm env:check",
      "node scripts/sync-links.mjs --check",
      "pnpm build",
      "pnpm test:examples",
    ]),
  );
  expect(linux.find((s) => s.id === "changes")?.if).toBe("github.event_name == 'pull_request'");
  expect(linux.find((s) => s.run === "pnpm check")?.if).toBe(
    "steps.changes.outputs.docs != 'true'",
  );
  expect(linux.find((s) => s.run === "pnpm test:docs")?.if).toBe(
    "steps.changes.outputs.docs == 'true'",
  );
  expect(linux.find((s) => s.with?.name === "ekiden-guide")?.if).toBe(
    "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && !inputs.smoke_in_package",
  );
});

it("checks the official main branch daily and supports explicit manual rebuilds", () => {
  expect(Object.keys(desktop.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
  expect(desktop.on.schedule).toEqual([{ cron: "0 19 * * *" }]);
  expect(desktop.on.workflow_dispatch.inputs.rebuild).toMatchObject({
    type: "boolean",
    default: false,
  });
  expect(desktop.jobs.plan.if).toBe(
    "github.ref == 'refs/heads/main' && github.repository_id == '1512711347' && github.event.repository.private == false",
  );
  expect(desktop.jobs.plan.outputs.build).toBe("${{ steps.plan.outputs.build }}");
  expect(desktop.jobs.plan.steps[0].with["fetch-depth"]).toBe(0);
  const setup = desktop.jobs.plan.steps.find((s: { uses?: string }) =>
    s.uses?.startsWith("pnpm/setup@"),
  );
  expect(setup.with).toMatchObject({ runtime: "node@24", "require-lockfile": true });
  const plan = desktop.jobs.plan.steps.find((s: { id?: string }) => s.id === "plan");
  expect(plan.run).toContain("node scripts/publish-desktop.ts --plan");
  expect(plan.env.REBUILD).toBe(
    "${{ github.event_name == 'workflow_dispatch' && inputs.rebuild }}",
  );
  expect(desktop.on.workflow_dispatch.inputs.migration).toMatchObject({
    type: "string",
    required: false,
  });
  const publish = desktop.jobs.publish.steps.find((s: { run?: string }) =>
    s.run?.includes("scripts/publish-desktop.ts"),
  );
  expect(plan.env.MIGRATION).toBe(
    "${{ github.event_name == 'workflow_dispatch' && inputs.migration || '' }}",
  );
  expect(publish.env.MIGRATION).toBe(plan.env.MIGRATION);
  expect(publish.env.REBUILD).toBe(plan.env.REBUILD);
  expect(desktop.jobs.build).toMatchObject({
    needs: "plan",
    if: "needs.plan.outputs.build == 'true'",
    uses: "./.github/workflows/build-desktop.yml",
    with: { windows_signing: "${{ needs.plan.outputs.signing }}" },
    secrets: { SIGNPATH_API_TOKEN: "${{ secrets.SIGNPATH_API_TOKEN }}" },
  });
  expect(Object.keys(pipeline.on)).toEqual(["workflow_call"]);
  expect(pipeline.env.WINDOWS_SIGNING).toBe("${{ inputs.windows_signing }}");
});

it("cancels superseded push and PR checks and serializes releases", () => {
  expect(checks.concurrency).toEqual({
    group:
      "check-${{ (github.event_name == 'pull_request' || github.event_name == 'push') && github.ref || github.run_id }}",
    "cancel-in-progress":
      "${{ github.event_name == 'pull_request' || github.event_name == 'push' }}",
  });
  expect(desktop.concurrency).toEqual({
    group: "desktop-release-${{ github.ref }}",
    "cancel-in-progress": false,
  });
  expect(desktop.jobs.publish.concurrency).toBeUndefined();
});

it("gates paired desktop releases on offline tests on every shipping platform and Linux", () => {
  expect(pipeline.jobs.check.uses).toBe("./.github/workflows/check.yml");
  if (desktop.env.WINDOWS_SIGNING === "unsigned") {
    expect(pipeline.jobs.package.needs).toBeUndefined();
  } else {
    expect(pipeline.jobs.package.needs).toBe("check");
  }
  expect(desktop.jobs.publish.needs).toBe("build");
  expect(desktop.jobs.publish.if).toBeUndefined();
  const steps: { run?: string; uses?: string }[] = desktop.jobs.publish.steps;
  const publish = steps.findIndex((step) => step.run?.includes("scripts/publish-desktop.ts"));
  expect(publish).toBeGreaterThan(0);
  const guard = steps[publish - 1];
  expect(guard?.run).toContain('test "$GITHUB_REF" = refs/heads/main');
  expect(guard?.run).toContain('git/ref/heads/main" --jq .object.sha)" = "$GITHUB_SHA"');
  expect(guard).not.toHaveProperty("continue-on-error");
  for (const job of [
    desktop.jobs.plan,
    desktop.jobs.build,
    pipeline.jobs.check,
    pipeline.jobs.package,
    checks.jobs.linux,
    checks.jobs.verify,
  ])
    expect(job["continue-on-error"]).toBeUndefined();
  const platforms = pipeline.jobs.package.strategy.matrix.include.map(
    (row: { platform: string }) => row.platform,
  );
  expect(platforms.sort()).toEqual(["macos-arm64", "windows-x64"]);
  expect(
    desktop.jobs.publish.steps.some((s: { run?: string }) =>
      s.run?.includes("cp third_party/Windows-installer-source.tar.gz packages/"),
    ),
  ).toBe(true);
  const downloads = desktop.jobs.publish.steps.filter((s: { uses?: string }) =>
    s.uses?.startsWith("actions/download-artifact@"),
  );
  expect(downloads.map((s: { with: unknown }) => s.with)).toEqual([
    { name: "desktop-windows-x64", path: "packages" },
    { name: "desktop-macos-arm64", path: "packages" },
  ]);
  expect(
    pipeline.jobs.package.steps.filter(
      (step: { run?: string; name?: string }) =>
        step.name?.startsWith("Archive and test") && step.run?.includes("check-package.mjs"),
    ),
  ).toHaveLength(2);
});

it("covers every test file exactly once on Windows and keeps full Linux and Mac checks", () => {
  const verify = checks.jobs.verify;
  const lanes: { runner: string; suite?: string }[] = verify.strategy.matrix.include;
  const windows = lanes.filter((lane) => lane.runner.startsWith("windows-"));
  expect(windows.map((lane) => lane.suite).sort()).toEqual(["cruise-core", "remaining"]);
  expect(projects.map(({ test }) => test.name).sort()).toEqual(["cruise-core", "remaining"]);
  const files = projects.flatMap(({ test }) =>
    globSync(test.include, { exclude: test.exclude ?? [] }),
  );
  expect(files.sort()).toEqual(globSync("tests/**/*.test.ts").sort());
  expect(lanes).toHaveLength(3);
  expect(lanes.some((lane) => lane.runner.startsWith("macos-"))).toBe(true);
  expect(verify.strategy["fail-fast"]).toBe(false);
  const steps = new Map<string, string>(
    verify.steps.map((s: { run: string; if: string }) => [s.run, s.if]),
  );
  expect(steps.get("pnpm test --project=${{ matrix.suite }}")).toBe("runner.os == 'Windows'");
  expect(steps.get("pnpm test")).toBe("runner.os == 'macOS'");
  const native = "matrix.suite != 'remaining'";
  expect(steps.get("pnpm test:desktop")).toBe(native + " && !inputs.smoke_in_package");
  expect(steps.get("pnpm exec tsc -p tsconfig.build.json")).toBe(
    native + " && inputs.smoke_in_package",
  );
  expect(steps.get("pnpm test:examples")).toBe(
    "matrix.suite != 'remaining' && !inputs.smoke_in_package",
  );
});

it("collects every parallel diagnostic and requires all static checks before the full suite", () => {
  const { scripts } = JSON.parse(read("package.json"));
  // A pnpm pattern can still succeed if a script is removed or renamed.
  const match = /^pnpm run --no-bail "\/(.+)\/" && pnpm test$/.exec(scripts.check);
  expect(match).not.toBeNull();
  const filter = new RegExp(match![1]!);
  expect(
    Object.keys(scripts)
      .filter((name) => filter.test(name))
      .sort(),
  ).toEqual(["format:check", "lint", "typecheck"]);
});

it("runs supervisor scenarios against the CLI built in the same job", () => {
  const steps: { run?: string; env?: Record<string, string> }[] = checks.jobs.verify.steps;
  const index = (run: string) => steps.findIndex((step) => step.run === run);
  for (const [run, built] of [
    ["pnpm test", "1"],
    [
      "pnpm test --project=${{ matrix.suite }}",
      "${{ matrix.suite == 'cruise-core' && '1' || '0' }}",
    ],
  ] as const) {
    const test = index(run);
    expect(steps[test]?.env?.EKIDEN_TEST_BUILT_CLI).toBe(built);
    for (const build of ["pnpm test:desktop", "pnpm exec tsc -p tsconfig.build.json"]) {
      expect(index(build)).toBeGreaterThanOrEqual(0);
      expect(index(build)).toBeLessThan(test);
    }
  }
  const linux: typeof steps = checks.jobs.linux.steps;
  const build = linux.findIndex((s) => s.run === "pnpm build");
  const test = linux.findIndex((s) => s.run === "pnpm check");
  expect(build).toBeGreaterThanOrEqual(0);
  expect(test).toBeGreaterThan(build);
  expect(linux[test]?.env).toMatchObject({
    EKIDEN_TEST_BUILT_CLI: "1",
    NODE_COMPILE_CACHE: "${{ runner.temp }}/ekiden-node",
  });
});

it("keeps desktop and offline checks on each platform before upload or signing", () => {
  expect(checks.on.workflow_call.inputs.smoke_in_package).toEqual({
    type: "boolean",
    default: false,
  });
  expect(pipeline.jobs.check.with.smoke_in_package).toBe(
    desktop.env.WINDOWS_SIGNING === "unsigned",
  );
  const { scripts } = JSON.parse(read("package.json"));
  expect(scripts["test:desktop"]).toBe("pnpm build && node scripts/check-desktop.mjs");
  expect(scripts["test:examples"].split(" && ")).toEqual([
    "node dist/cli.js doctor --config-only --config examples/ekiden.json",
    "node dist/cli.js doctor --config-only --config examples/autopilot.json",
    "pnpm example:chat",
    "pnpm example:relay",
    "pnpm example:cruise",
    "pnpm example:teamwork",
  ]);
  type Step = { name?: string; run?: string; with?: { name?: string } };
  const steps: Step[] = pipeline.jobs.package.steps;
  const archived = steps.findLastIndex((step) => step.name?.startsWith("Archive and test"));
  const upload = steps.findIndex((step) => step.with?.name?.startsWith("desktop-"));
  for (const run of ["node scripts/check-desktop.mjs", "pnpm example:relay"]) {
    const index = steps.findIndex((step) => step.run === run);
    expect(index).toBeGreaterThan(archived);
    expect(index).toBeLessThan(upload);
    expect(steps[index]).toMatchObject({ if: "env.WINDOWS_SIGNING == 'unsigned'" });
    expect(steps[index]).not.toHaveProperty("continue-on-error");
  }
});

it("keeps third-party actions immutable and publishing privileges out of test and package jobs", () => {
  for (const workflow of [checks, desktop, pipeline]) {
    expect(workflow.permissions).toEqual({ contents: "read" });
    for (const [key, job] of Object.entries<{ permissions?: unknown; steps?: { uses?: string }[] }>(
      workflow.jobs,
    )) {
      if (key === "package" || key === "build")
        expect(job.permissions).toEqual({ contents: "read", actions: "read" });
      else if (key !== "publish") expect(job.permissions).toBeUndefined();
      for (const step of job.steps ?? [])
        if (step.uses) expect(step.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    }
  }
  expect(desktop.jobs.publish.permissions).toEqual({ contents: "write", actions: "write" });
});

it("keeps the per-user NSIS and SignPath contracts in sync with the release pipeline", () => {
  const { nsis } = JSON.parse(read("package.json")).build;
  expect(nsis).toMatchObject({
    artifactName: "Ekiden-windows-x64-setup.exe",
    perMachine: false,
    oneClick: true,
    createDesktopShortcut: false,
    createStartMenuShortcut: true,
    runAfterFinish: false,
    deleteAppDataOnUninstall: false,
  });
  expect(["unsigned", "signpath"]).toContain(desktop.env.WINDOWS_SIGNING);
  type Step = {
    id?: string;
    name?: string;
    uses?: string;
    run?: string;
    if?: string;
    with?: Record<string, string>;
  };
  const steps: Step[] = pipeline.jobs.package.steps;
  const preflight = steps.find((step) => step.id === "pe");
  expect(preflight).toMatchObject({
    if: "runner.os == 'Windows' && env.WINDOWS_SIGNING == 'signpath'",
    env: { CHECK_RESULTS: "${{ toJSON(needs) }}" },
  });
  expect(preflight?.run).toContain(
    "($env:CHECK_RESULTS | ConvertFrom-Json).check.result -ne 'success'",
  );
  expect(preflight).not.toHaveProperty("continue-on-error");
  const requests = steps.filter((step) => step.uses?.startsWith("signpath/"));
  expect(requests).toHaveLength(2);
  const stages = ["windows-inner", "windows-installer"];
  for (const [index, request] of requests.entries()) {
    const id = index === 0 ? "inner" : "outer";
    expect(request.if).toBe("runner.os == 'Windows' && env.WINDOWS_SIGNING == 'signpath'");
    expect(request.with).toMatchObject({
      "api-token": "${{ secrets.SIGNPATH_API_TOKEN }}",
      "artifact-configuration-slug": stages[index],
      "github-artifact-id": "${{ steps." + id + ".outputs.artifact-id }}",
      "wait-for-completion": true,
    });
    const upload = steps.find((step) => step.id === id)!;
    expect(upload.if).toBe(request.if);
    expect(steps.indexOf(upload)).toBeLessThan(steps.indexOf(request));
    const xml = read(".github/signpath/" + stages[index] + ".xml");
    expect(
      Array.from(
        xml.matchAll(
          /<pe-file path="([^"]+)" product-name="Ekiden" product-version="\$\{version\}">/g,
        ),
        (m) => m[1],
      ),
    ).toEqual(index === 0 ? ["Ekiden.exe", "Uninstall Ekiden.exe"] : [nsis.artifactName]);
  }
  expect(steps.filter((step) => JSON.stringify(step).includes("SIGNPATH_API_TOKEN"))).toEqual(
    requests,
  );
  const assemble = steps.findIndex((step) => step.run?.includes("windows-installer.mjs assemble"));
  expect(steps[assemble]?.run).toMatch(/check-windows\.ps1 -Phase inner[\s\S]*assemble/);
  const smoke = steps.findIndex((step) => step.run?.includes("check-windows.ps1 -Phase installer"));
  const finalUpload = steps.findIndex((step) => step.with?.name?.startsWith("desktop-"));
  expect(steps.indexOf(requests[0]!)).toBeLessThan(assemble);
  expect(assemble).toBeLessThan(steps.indexOf(requests[1]!));
  expect(steps.indexOf(requests[1]!)).toBeLessThan(smoke);
  expect(smoke).toBeLessThan(finalUpload);
  expect(steps[smoke]?.if).toBe("runner.os == 'Windows'");
});

it("scans a tracked snapshot with a checksum-pinned CLI and redacted output", () => {
  const scan = checks.jobs.linux.steps.find((step: { run?: string }) =>
    step.run?.includes("gitleaks dir"),
  );
  expect(scan.if).toBeUndefined();
  expect(scan.run).toContain("git archive HEAD");
  expect(scan.run).toMatch(/[a-f0-9]{64} .*sha256sum --check/);
  expect(scan.run).toContain("--redact=100");
  expect(scan.run).toContain("--ignore-gitleaks-allow");
  expect(scan.run).not.toContain("--exit-code 0");
});

it("uses one application file allowlist and preserves native runtime notices", () => {
  const { build } = JSON.parse(read("package.json"));
  // A platform-specific list of exclusions can make electron-builder include
  // the entire checkout as an additional file set.
  expect(build.win.files).toBeUndefined();
  expect(build.mac.files).toBeUndefined();
  expect(build.files).toEqual(expect.arrayContaining(["dist/**/*", "desktop/**/*", "!**/*.map"]));
  expect(build.files).not.toContain("**/*");
  expect(build.mac.extraResources.map((r: { to: string }) => r.to)).toEqual(
    expect.arrayContaining(["LICENSE.electron.txt", "LICENSES.chromium.html"]),
  );
  expect(build.extraResources).toContainEqual({
    from: "dist/THIRD-PARTY-NOTICES.txt",
    to: "THIRD-PARTY-NOTICES.txt",
  });
  const steps = pipeline.jobs.package.steps;
  const inspection = steps.findIndex((s: { run?: string }) =>
    s.run?.includes("check-package.mjs build/windows/win-unpacked"),
  );
  expect(inspection).toBeGreaterThan(-1);
  expect(inspection).toBeLessThan(steps.findIndex((s: { id?: string }) => s.id === "inner"));
});

it("keeps GitHub community forms readable and points sensitive reports at the private process", () => {
  const dir = ".github/ISSUE_TEMPLATE/";
  for (const name of readdirSync(dir).filter((f) => f.endsWith(".yml"))) {
    const form = parse(read(dir + name));
    if (name === "config.yml") {
      expect(form.contact_links[0].url).toMatch(/\/SECURITY\.md$/);
      continue;
    }
    expect(form.name).toBeTruthy();
    const ids = form.body.flatMap((field: { id?: string }) => (field.id ? [field.id] : []));
    expect(new Set(ids).size).toBe(ids.length);
  }
  const maintenance = parse(read(".github/dependabot.yml"));
  expect(
    maintenance.updates.map((row: Record<string, string>) => row["package-ecosystem"]).sort(),
  ).toEqual(["github-actions", "npm"]);
});
