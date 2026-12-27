import { setTimeout as delay } from "node:timers/promises";

import { expect, it } from "vitest";

import { runCommand, type ProcessStopped } from "../src/process.js";

it("captures UTF-8 output while publishing it", async () => {
  let streamed = "";
  const result = await runCommand(
    [process.execPath, "-e", 'console.log("嗨")'],
    process.cwd(),
    AbortSignal.timeout(3000),
    (chunk) => {
      streamed += chunk;
    },
  );
  expect(result.code).toBe(0);
  expect(result.stdout.toString().trim()).toBe("嗨");
  expect(streamed.trim()).toBe("嗨");
});

it("reports unexpected child termination separately from cancellation", async () => {
  const windows = process.platform === "win32";
  const command = windows ? "process.exit(73)" : 'process.kill(process.pid, "SIGTERM")';
  const result = await runCommand(
    [process.execPath, "-e", command],
    process.cwd(),
    AbortSignal.timeout(3000),
  );
  expect(result).toMatchObject(windows ? { code: 73 } : { code: null, signal: "SIGTERM" });
  expect(result.stderr).toBe("");
});

it("stops its own command tree on cancellation", async () => {
  const controller = new AbortController();
  const command = [
    process.execPath,
    "-e",
    'const {spawn}=require("node:child_process");' +
      'const child=spawn(process.execPath,["-e","setTimeout(()=>{},20000)"],{stdio:"inherit",windowsHide:true});' +
      "console.log(child.pid);setTimeout(()=>{},20000);",
  ];
  let descendant = 0;
  const result = runCommand(
    command,
    process.cwd(),
    AbortSignal.any([controller.signal, AbortSignal.timeout(7000)]),
    (chunk) => {
      descendant = Number(chunk.trim());
      if (descendant > 0) controller.abort();
    },
  );
  await expect(result).rejects.toMatchObject({ stopped: true } satisfies Partial<ProcessStopped>);
  expect(descendant).toBeGreaterThan(0);
  let running = true;
  for (let attempt = 0; attempt < 20 && running; attempt++) {
    try {
      process.kill(descendant, 0);
    } catch {
      running = false;
    }
    if (running) await delay(100);
  }
  // On POSIX, a killed descendant can remain visible as a zombie until its new parent reaps it.
  if (process.platform === "win32") expect(running).toBe(false);
}, 12_000);
