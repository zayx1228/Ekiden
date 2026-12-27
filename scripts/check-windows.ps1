param(
  [Parameter(Mandatory)]
  [ValidateSet('inner', 'installer')]
  [string] $Phase
)

$ErrorActionPreference = 'Stop'
$manifest = Get-Content -Raw -LiteralPath package.json | ConvertFrom-Json
$setup = $manifest.build.nsis.artifactName
$root = Join-Path $PWD 'build/windows'
$signing = $env:WINDOWS_SIGNING -ceq 'signpath'
if (!$signing -and $env:WINDOWS_SIGNING -cne 'unsigned') { throw 'Unknown Windows signing mode' }

function Assert-EkidenBinary([string] $File) {
  $info = (Get-Item -LiteralPath $File).VersionInfo
  if ($info.ProductName -cne 'Ekiden' -or $info.ProductVersion -cne "$($manifest.version).0") {
    throw "Wrong product or version in $File"
  }
  $signature = Get-AuthenticodeSignature -LiteralPath $File
  if ($signing) {
    if ($signature.Status -ne 'Valid' -or $signature.SignatureType -ne 'Authenticode' -or
        !$signature.TimeStamperCertificate -or
        $signature.SignerCertificate.GetNameInfo('SimpleName', $false) -cne 'SignPath Foundation') {
      throw "Missing or invalid timestamped SignPath Foundation signature on $File"
    }
  } elseif ($signature.Status -ne 'NotSigned') {
    throw "Unexpected signature on $File in unsigned mode"
  }
  Write-Host "$File $($info.ProductVersion) $($signature.Status)"
}

if ($Phase -eq 'inner') {
  if (!$signing) { throw 'A signed payload is required' }
  Assert-EkidenBinary "$root/signed-inner/Ekiden.exe"
  Assert-EkidenBinary "$root/signed-inner/Uninstall Ekiden.exe"
  exit 0
}

# Only exercise the installer on a fresh, disposable Windows runner.
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:EKIDEN_RUNNER -ne 'github-hosted' -or !$env:RUNNER_TEMP) {
  throw 'Installer smoke tests require a GitHub-hosted Windows runner'
}
$target = Join-Path $env:LOCALAPPDATA 'Programs/Ekiden Desktop'
$launcher = Join-Path $env:LOCALAPPDATA 'Programs/Ekiden'
$profileDir = Join-Path $env:APPDATA 'Ekiden'
$shortcut = Join-Path ([Environment]::GetFolderPath('Programs', 'DoNotVerify')) 'Ekiden.lnk'
$desktop = Join-Path ([Environment]::GetFolderPath('DesktopDirectory', 'DoNotVerify')) 'Ekiden.lnk'
foreach ($path in @($target, $launcher, $profileDir, $shortcut, $desktop)) {
  if (Test-Path -LiteralPath $path) { throw "Refusing to replace $path" }
}

function Invoke-EkidenSetup([string] $File, [string] $Arguments) {
  $process = Start-Process -FilePath $File -ArgumentList $Arguments -PassThru -WindowStyle Hidden -Wait
  if ($process.ExitCode -ne 0) { throw "$File failed with exit code $($process.ExitCode)" }
}

function Assert-EkidenCopy([string] $Source, [string] $Destination) {
  if ((Get-FileHash -LiteralPath $Source).Hash -ne (Get-FileHash -LiteralPath $Destination).Hash) {
    throw "Unexpected payload in $Destination"
  }
}

$installer = if ($signing) { "$root/signed-setup/$setup" } else { "$root/$setup" }
Assert-EkidenBinary $installer
# Use the default installation path. An explicit /D would hide directory
# collisions with the ZIP launcher. Preserve both that tree and the user profile.
$markers = foreach ($dir in @($launcher, $profileDir)) {
  $null = New-Item -ItemType Directory -Path $dir
  $file = Join-Path $dir 'existing-data.txt'
  Set-Content -LiteralPath $file -Value 'preserve'
  $file
}
Invoke-EkidenSetup $installer '/S'
$uninstaller = Join-Path $target 'Uninstall Ekiden.exe'
Assert-EkidenBinary "$target/Ekiden.exe"
Assert-EkidenBinary $uninstaller
Assert-EkidenCopy "$root/win-unpacked/Ekiden.exe" "$target/Ekiden.exe"
Assert-EkidenCopy "$root/win-unpacked/resources/app.asar" "$target/resources/app.asar"
if ($signing) { Assert-EkidenCopy "$root/signed-inner/Uninstall Ekiden.exe" $uninstaller }
if (!(Test-Path -LiteralPath $shortcut) -or (Test-Path -LiteralPath $desktop)) {
  throw 'Expected a Start menu shortcut only'
}
node scripts/check-package.mjs $target
if ($LASTEXITCODE) { throw 'Installed application failed CLI checks' }
Invoke-EkidenSetup $uninstaller '/S'
foreach ($path in @("$target/Ekiden.exe", $uninstaller, $shortcut)) {
  if (Test-Path -LiteralPath $path) { throw "Uninstall left $path behind" }
}
foreach ($file in $markers) {
  if ((Get-Content -LiteralPath $file) -cne 'preserve') { throw "Unexpected change to $file" }
}
Copy-Item -LiteralPath $installer -Destination $setup
Write-Host 'Windows install, CLI and uninstall passed'
