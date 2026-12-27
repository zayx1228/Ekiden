import { copyFileSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { Arch, Platform, build } from "electron-builder";

const output = resolve("build/windows");
const app = join(output, "win-unpacked");
const manifest = JSON.parse(readFileSync("package.json", "utf8"));
const setup = manifest.build.nsis.artifactName;
const uninstaller = "Uninstall Ekiden.exe";

// NSIS embeds and then deletes the uninstaller. Intercept it at the builder's
// signing hook so it can travel with the app in the first SignPath request.
function uninstallerHook(phase, folder) {
  let handled = false;
  return {
    async sign({ path }) {
      if (!path.endsWith(".__uninstaller.exe")) return;
      if (handled) throw new Error("Unexpected second NSIS uninstaller");
      const staged = join(folder, uninstaller);
      if (phase === "prepare") copyFileSync(path, staged);
      else if (phase === "assemble") copyFileSync(staged, path);
      else throw new Error("Invalid NSIS signing phase");
      handled = true;
    },
    check() {
      if (!handled) throw new Error("NSIS uninstaller hook was not called");
    },
  };
}

async function installer(phase) {
  if (process.platform !== "win32" || process.arch !== "x64")
    throw new Error("Requires Windows x64");
  if (!["unsigned", "prepare", "assemble"].includes(phase)) throw new Error("Invalid signing mode");
  const assemble = phase === "assemble";
  const stage = join(output, assemble ? "signed-inner" : "unsigned-inner");
  const destination = assemble ? join(output, "repack") : output;
  const hook = phase === "unsigned" ? undefined : uninstallerHook(phase, stage);
  if (phase === "prepare") mkdirSync(stage, { recursive: true });
  if (assemble) copyFileSync(join(stage, "Ekiden.exe"), join(app, "Ekiden.exe"));

  const artifacts = await build({
    targets: Platform.WINDOWS.createTarget("nsis", Arch.x64),
    publish: "never",
    ...(assemble && { prepackaged: app }),
    // The PE writer expands ProductVersion to four parts. Match it in both
    // NSIS resources so SignPath can enforce one exact version across requests.
    effectiveOptionComputed: ([defines, commands]) => {
      // Programs/Ekiden is already owned by the independent portable launcher.
      // NSIS may remove its entire install tree during upgrades or uninstall.
      defines.APP_FILENAME = "Ekiden Desktop";
      commands.VIAddVersionKey = commands.VIAddVersionKey.map((line) =>
        line.replace(
          / ProductVersion "[^"]+"$/,
          ' ProductVersion "' + commands.VIProductVersion + '"',
        ),
      );
      return false;
    },
    config: {
      directories: { output: destination },
      publish: null,
      buildNumber: "0",
      buildVersion: manifest.version,
      ...(hook && {
        win: { signtoolOptions: { sign: hook.sign, signingHashAlgorithms: ["sha256"] } },
      }),
    },
  });
  hook?.check();
  const exe = join(destination, setup);
  if (!artifacts.includes(exe) || !statSync(exe).size) throw new Error("Missing Windows installer");
  if (phase === "prepare") copyFileSync(join(app, "Ekiden.exe"), join(stage, "Ekiden.exe"));
  console.log("Windows installer:", exe);
}

if (import.meta.main) {
  const mode = process.env.WINDOWS_SIGNING ?? "unsigned";
  if (mode !== "unsigned" && mode !== "signpath") throw new Error("Invalid Windows signing mode");
  const action = process.argv[2];
  if (action && (mode !== "signpath" || action !== "assemble"))
    throw new Error("Unexpected installer action");
  await installer(action ?? (mode === "signpath" ? "prepare" : "unsigned"));
}
