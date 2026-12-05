# Installs Node.js for this Windows user only (#325), the way ./ethps does on Linux and macOS: the official
# zip from nodejs.org, checked against its published checksum, unpacked into %LOCALAPPDATA%\ethps.
# No winget, no admin rights, no UAC prompt. Prints the folder holding node.exe; exit code 1 on failure.
param([Parameter(Mandatory = $true)][string]$Version)
$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"  # the progress bar makes Invoke-WebRequest many times slower

$arch = if ($env:PROCESSOR_ARCHITECTURE -eq "ARM64") { "arm64" } else { "x64" }
$name = "node-v$Version-win-$arch"
$base = Join-Path $env:LOCALAPPDATA "ethps"
$target = Join-Path $base $name
if (Test-Path (Join-Path $target "node.exe")) { Write-Output $target; exit 0 }

New-Item -ItemType Directory -Force -Path $base | Out-Null
$work = Join-Path $base (".node-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $work | Out-Null

function Get-WithRetry([string]$Url, [string]$OutFile) {
  for ($try = 1; $try -le 3; $try++) {
    try {
      Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing -TimeoutSec 120
      return
    } catch {
      [Console]::Error.WriteLine("Download of $Url failed (try $try of 3): $($_.Exception.Message)")
      if ($try -eq 3) { throw }
      Start-Sleep -Seconds (3 * $try)
    }
  }
}

try {
  [Console]::Error.WriteLine("Downloading Node.js $Version from nodejs.org...")
  $zip = Join-Path $work "$name.zip"
  $sums = Join-Path $work "SHASUMS256.txt"
  Get-WithRetry "https://nodejs.org/dist/v$Version/$name.zip" $zip
  Get-WithRetry "https://nodejs.org/dist/v$Version/SHASUMS256.txt" $sums
  $expected = (Select-String -Path $sums -Pattern " $name\.zip$" | Select-Object -First 1).Line.Split(" ")[0]
  $actual = (Get-FileHash -Algorithm SHA256 $zip).Hash.ToLower()
  if (-not $expected -or $expected.ToLower() -ne $actual) {
    [Console]::Error.WriteLine("The Node.js download did not match its published checksum, so it was not installed. Check your internet connection, then double-click Install ETHPS again.")
    exit 1
  }
  Expand-Archive -Path $zip -DestinationPath $work -Force
  if (Test-Path $target) { Remove-Item -Recurse -Force $target }
  Move-Item (Join-Path $work $name) $target
  Write-Output $target
  exit 0
} catch {
  [Console]::Error.WriteLine("Node.js could not be downloaded. Check your internet connection, then double-click Install ETHPS again.")
  exit 1
} finally {
  if (Test-Path $work) { Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue }
}
