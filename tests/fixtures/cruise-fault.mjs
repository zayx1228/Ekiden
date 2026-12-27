// Preload only in the real CLI fault-injection tests. Interrupt workers
// after SQLite has committed, without letting workflow finally blocks run.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

if (process.argv[2] === "--cruise-worker") {
  // Patch the same Store module as the worker, including the compiled CLI.
  const { Store } = await import(new URL("./store.js", pathToFileURL(process.argv[1])).href);
  const mode = process.env.EKIDEN_TEST_CRASH;
  const method = ["between", "isolation-faults"].includes(mode) ? "release" : "create";
  const original = Store.prototype[method];
  Store.prototype[method] = function (...args) {
    const value = original.apply(this, args);
    const run = method === "create" ? value : args[0];
    let fault = mode;
    if (mode === "isolation-faults") {
      // Each failure follows a durable checkpoint in the same cruise.
      const { repairs, setup } = run.autopilot ?? {};
      if (repairs?.exhausted) fault = "exhausted";
      else if (setup?.retryAt) fault = setup.retries === 1 ? "setup" : "setup-error";
      else return value;
    }
    const marker = join(
      this.directory,
      mode === "isolation-faults" ? "crashed-" + fault : "crashed",
    );
    if (!existsSync(marker) && run.autopilot?.id) {
      writeFileSync(marker, JSON.stringify({ runId: run.id, ...run.autopilot }));
      if (mode === "supervisor-live") {
        process.send?.({ fixture: "created" });
        return value;
      }
      if (mode === "cancel" || mode === "abort") this.requestCancel(run.id);
      if (mode === "unknown" || mode === "abort") this.begin(run, "planner");
      if (mode === "drift") writeFileSync(join(run.cwd, "external.txt"), "user edit");
      if (fault === "setup-error") throw new Error("Lost the retry notification");
      process.exit(86);
    }
    return value;
  };
} else if (
  process.env.EKIDEN_TEST_CRASH?.startsWith("supervisor") &&
  process.argv.includes("autopilot")
) {
  // Crash the test CLI before it can observe the first worker's exit. Neither
  // the replacement watcher nor any unrelated parent process is signaled.
  const { ChildProcess } = await import("node:child_process");
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    if (options.args.includes("--cruise-worker")) {
      if (process.env.EKIDEN_TEST_CRASH === "supervisor-live")
        this.on("message", (m) => {
          if (m.fixture === "created") process.exit(87);
        });
      else this.once("exit", () => process.exit(87));
    }
    return spawn.call(this, options);
  };
} else if (process.env.EKIDEN_TEST_CRASH === "abort") {
  // Deliver Ctrl+C in the test CLI just before its worker exit handler.
  const { ChildProcess } = await import("node:child_process");
  const spawn = ChildProcess.prototype.spawn;
  ChildProcess.prototype.spawn = function (options) {
    if (options.args.includes("--cruise-worker")) this.once("exit", () => process.emit("SIGINT"));
    return spawn.call(this, options);
  };
}
