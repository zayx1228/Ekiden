import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { extname, resolve } from "node:path";

import { BRAND } from "./brand.js";

// A per-user shortcut works without administrator privileges. Pass paths as
// data, including for directories containing spaces or PowerShell metacharacters.
const shortcut = `
$ErrorActionPreference = 'Stop'
$shell = New-Object -ComObject WScript.Shell
$folder = $env:EKIDEN_SHORTCUT_FOLDER
if (-not $folder) { $folder = $shell.SpecialFolders.Item('Startup') }
if (-not $folder -or -not (Test-Path -LiteralPath $folder -PathType Container)) { throw 'Startup folder not found' }
$file = Join-Path $folder ($env:EKIDEN_LINK_NAME + '.lnk')
# WScript can create a shortcut, but its ANSI argument handling loses Unicode.
# Use the Windows Shell to read and write the actual command.
if (!(Test-Path -LiteralPath $file)) {
  if ($env:EKIDEN_LINK_ACTION -ne 'install') { 'Disabled: ' + $file; return }
  $newLink = $shell.CreateShortcut($file)
  $newLink.Description = $env:EKIDEN_LINK_NAME
  $newLink.Save()
}
$items = (New-Object -ComObject Shell.Application).NameSpace($folder)
$link = $items.ParseName($env:EKIDEN_LINK_NAME + '.lnk').GetLink()
if ($link.Description -ne $env:EKIDEN_LINK_NAME) { throw 'Existing shortcut is not managed by Ekiden' }
switch ($env:EKIDEN_LINK_ACTION) {
  'install' {
    $link.Path = $env:EKIDEN_NODE
    $link.Arguments = $env:EKIDEN_LINK_ARGS
    $link.WorkingDirectory = Split-Path -LiteralPath $env:EKIDEN_NODE
    $link.ShowCommand = 7
    $link.Save()
    'Enabled: ' + $file
  }
  'uninstall' {
    Remove-Item -LiteralPath $file
    'Disabled: ' + $file
  }
  'status' {
    if ($link.Path -ne $env:EKIDEN_NODE -or $link.Arguments -cne $env:EKIDEN_LINK_ARGS) { 'Outdated: ' + $file }
    else { 'Enabled: ' + $file }
  }
}
`;

export function manageLoginRecovery(
  action: "install" | "uninstall" | "status",
  entry: string,
  directory: string,
  folder?: string,
) {
  if (process.platform !== "win32")
    throw new Error("Use recovery run with your operating system's login manager.");
  if (action === "install" && extname(entry) !== ".js")
    throw new Error("Install with the built CLI: node dist/cli.js recovery install");
  const state = resolve(directory);
  const suffix = createHash("sha256").update(state.toLowerCase()).digest("hex").slice(0, 12);
  const quote = (path: string) => '"' + path.replace(/\\$/, "\\\\") + '"';
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", shortcut], {
    env: {
      ...process.env,
      EKIDEN_SHORTCUT_FOLDER: folder ?? "",
      EKIDEN_LINK_NAME: BRAND.label + " Recovery " + suffix,
      EKIDEN_LINK_ACTION: action,
      EKIDEN_NODE: process.execPath,
      EKIDEN_LINK_ARGS: quote(resolve(entry)) + " --state-dir " + quote(state) + " recovery run",
    },
    encoding: "utf8",
    windowsHide: true,
    timeout: 15000,
  }).trim();
}
