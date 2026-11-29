# Sets up a Windows test machine for release QA, once. Run as the normal user who runs QA,
# never as an administrator. Nothing is installed on the machine: no installer runs, nothing is
# added to PATH or the registry, so the product under test sees the machine as it was (for
# example, with no Git of its own). Everything goes into one folder, QA_HOME (default
# %USERPROFILE%\jouzu-qa):
#   tools\node, tools\gh, tools\7zip   portable copies, checked against their published checksums
#   browsers\                          Playwright's Chromium
#   repo\                              this repository (downloaded as an archive, not cloned)
#   credentials.env                    a template, readable only by this account
# Run it again at any time: it updates the repository and anything missing, then checks the
# machine. Usage:
#   powershell -ExecutionPolicy Bypass -File setup.ps1 -Role windows-clean [-Ref main]
param(
  [Parameter(Mandatory = $true)][ValidateSet('windows-clean', 'windows-upgrade')][string]$Role,
  [string]$Ref = 'main',
  [string]$QaHome = $(if ($env:QA_HOME) { $env:QA_HOME } else { Join-Path $env:USERPROFILE 'jouzu-qa' })
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Repo = 'shisa-ai/jouzu-desktop-qa'
$Tools = Join-Path $QaHome 'tools'
New-Item -ItemType Directory -Force $Tools, (Join-Path $QaHome 'browsers') | Out-Null
$Temp = Join-Path $QaHome 'download'
New-Item -ItemType Directory -Force $Temp | Out-Null

function Get-Json($Url) { Invoke-RestMethod -Uri $Url -Headers @{ 'User-Agent' = 'jouzu-qa-setup' } }
function Get-File($Url, $Path) { Invoke-WebRequest -Uri $Url -OutFile $Path -Headers @{ 'User-Agent' = 'jouzu-qa-setup' } }
function Assert-Hash($Path, $Want) {
  if (-not $Want) { throw "no published checksum for $(Split-Path -Leaf $Path)" }
  $have = (Get-FileHash $Path -Algorithm SHA256).Hash.ToLower()
  if ($have -ne $Want.ToLower()) { throw "checksum of $(Split-Path -Leaf $Path) does not match the published one" }
}

# Node.js: the newest 22.x, portable zip, checked against SHASUMS256.txt.
$node = Join-Path $Tools 'node\node.exe'
if (-not (Test-Path $node)) {
  $v = ((Get-Json 'https://nodejs.org/dist/index.json') | Where-Object { $_.version -like 'v22.*' } | Select-Object -First 1).version
  $name = "node-$v-win-x64.zip"
  Get-File "https://nodejs.org/dist/$v/$name" "$Temp\$name"
  $sums = (Invoke-WebRequest "https://nodejs.org/dist/$v/SHASUMS256.txt" -UseBasicParsing).Content
  Assert-Hash "$Temp\$name" (($sums -split "`n" | Where-Object { $_ -match " $([regex]::Escape($name))$" }) -split '\s+')[0]
  Expand-Archive "$Temp\$name" "$Temp\node" -Force
  Move-Item "$Temp\node\node-$v-win-x64" (Join-Path $Tools 'node')
}

# GitHub CLI: the newest release, portable zip, checked against its checksums file.
$gh = Join-Path $Tools 'gh\bin\gh.exe'
if (-not (Test-Path $gh)) {
  $release = Get-Json 'https://api.github.com/repos/cli/cli/releases/latest'
  $asset = $release.assets | Where-Object { $_.name -match '_windows_amd64\.zip$' } | Select-Object -First 1
  $sumsAsset = $release.assets | Where-Object { $_.name -match '_checksums\.txt$' } | Select-Object -First 1
  Get-File $asset.browser_download_url "$Temp\$($asset.name)"
  $sums = (Invoke-WebRequest $sumsAsset.browser_download_url -UseBasicParsing).Content
  Assert-Hash "$Temp\$($asset.name)" (($sums -split "`n" | Where-Object { $_ -match "  $([regex]::Escape($asset.name))$" }) -split '\s+')[0]
  Expand-Archive "$Temp\$($asset.name)" (Join-Path $Tools 'gh') -Force
}

# 7-Zip (unpacks the product's installer): 7zr.exe opens the 7-Zip x64 package without running it.
$sevenZip = Join-Path $Tools '7zip\7z.exe'
if (-not (Test-Path $sevenZip)) {
  $release = Get-Json 'https://api.github.com/repos/ip7z/7zip/releases/latest'
  $sevenR = $release.assets | Where-Object { $_.name -eq '7zr.exe' }
  $package = $release.assets | Where-Object { $_.name -match '^7z\d+-x64\.exe$' } | Select-Object -First 1
  Get-File $sevenR.browser_download_url "$Temp\7zr.exe"; Assert-Hash "$Temp\7zr.exe" ($sevenR.digest -replace '^sha256:', '')
  Get-File $package.browser_download_url "$Temp\$($package.name)"; Assert-Hash "$Temp\$($package.name)" ($package.digest -replace '^sha256:', '')
  & "$Temp\7zr.exe" x -y "-o$(Join-Path $Tools '7zip')" "$Temp\$($package.name)" | Out-Null
  if (-not (Test-Path $sevenZip)) { throw '7-Zip could not be unpacked' }
}

# This repository at -Ref, as an archive (no Git needed or installed). The commit is kept in .qa-commit.
$commit = (Get-Json "https://api.github.com/repos/$Repo/commits/$Ref").sha
$repoDir = Join-Path $QaHome 'repo'
$current = if (Test-Path "$repoDir\.qa-commit") { (Get-Content "$repoDir\.qa-commit").Trim() } else { '' }
if ($current -ne $commit) {
  Get-File "https://codeload.github.com/$Repo/zip/$commit" "$Temp\repo.zip"
  Remove-Item -Recurse -Force "$Temp\repo" -ErrorAction SilentlyContinue
  Expand-Archive "$Temp\repo.zip" "$Temp\repo" -Force
  Remove-Item -Recurse -Force $repoDir -ErrorAction SilentlyContinue
  Move-Item (Get-ChildItem "$Temp\repo" | Select-Object -First 1).FullName $repoDir
  Set-Content "$repoDir\.qa-commit" $commit
}

# npm packages and Playwright's Chromium, with the portable Node (not on PATH).
$env:PLAYWRIGHT_BROWSERS_PATH = Join-Path $QaHome 'browsers'
Push-Location $repoDir
& (Join-Path $Tools 'node\node.exe') (Join-Path $Tools 'node\node_modules\npm\bin\npm-cli.js') install --no-audit --no-fund
& (Join-Path $Tools 'node\node.exe') 'node_modules\@playwright\test\cli.js' install chromium
Pop-Location

# Credentials: a template only this account can read. Fill in the values by hand.
$cred = Join-Path $QaHome 'credentials.env'
if (-not (Test-Path $cred)) {
  @('# Release QA credentials for this account. Never copy this file into a repository.',
    '# GH_TOKEN: reads the product releases (only if gh is not signed in under QA_HOME\gh-config).',
    'GH_TOKEN=', 'QA_BOT_TOKEN=', 'JOUZU_QA_SHISA_KEY=', 'JOUZU_QA_SHISA_FREE_KEY=', 'JOUZU_QA_CHATGPT_AUTH=') | Set-Content $cred
  icacls $cred /inheritance:r /grant "$($env:USERNAME):F" | Out-Null
}
Remove-Item -Recurse -Force $Temp -ErrorAction SilentlyContinue

$env:QA_HOME = $QaHome
& (Join-Path $Tools 'node\node.exe') (Join-Path $repoDir 'tools\machine\qa.mjs') check --role $Role
Write-Host "`nNext: node is at $Tools\node\node.exe (not on PATH). A round is one command:"
Write-Host "  & '$Tools\node\node.exe' '$repoDir\tools\machine\qa.mjs' run --role $Role --version <version>"
