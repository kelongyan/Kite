#Requires -Version 7.0
<#
  Mirror Kite code, tags, and release assets from GitHub to Gitee.

  Usage:
    pwsh scripts/sync-to-gitee.ps1 -CodeOnly
    pwsh scripts/sync-to-gitee.ps1 -Tag v2.0.0 -FromGitHub
    pwsh scripts/sync-to-gitee.ps1 -Tag v2.0.0 -Assets "a.exe","b.deb" -NotesFile .tmp/notes.md

  Authentication:
    GITEE_TOKEN environment variable, -Token, or a local .gitee-token file.

  GitHub is the source repository. Never edit or release directly on Gitee.
#>
[CmdletBinding()]
param(
  [string]$Tag,
  [string[]]$Assets = @(),
  [string]$NotesFile,
  [string]$Token = $env:GITEE_TOKEN,
  [string]$Owner = "yankelong",
  [string]$Repo = "Kite",
  [switch]$CodeOnly,
  [switch]$FromGitHub
)

$ErrorActionPreference = "Stop"
$ProgressPreference = "SilentlyContinue"

$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

if (-not $Token) {
  $tokenPath = Join-Path $root ".gitee-token"
  if (Test-Path -LiteralPath $tokenPath) {
    $Token = (Get-Content -LiteralPath $tokenPath -Raw).Trim()
  }
}
if (-not $Token) {
  throw "Missing Gitee token. Set GITEE_TOKEN, pass -Token, or create .gitee-token."
}

if ($Assets.Count -eq 1 -and $Assets[0] -match ',') {
  $Assets = $Assets[0] -split ',' | ForEach-Object { $_.Trim().Trim('"') }
}

$curl = if (Get-Command curl.exe -ErrorAction SilentlyContinue) {
  "curl.exe"
} elseif (Get-Command curl -ErrorAction SilentlyContinue) {
  "curl"
} else {
  throw "curl is required."
}

$giteePushUrl = "https://oauth2:$Token@gitee.com/$Owner/$Repo.git"
$api = "https://gitee.com/api/v5/repos/$Owner/$Repo"

Write-Host "[sync] Push main and tags to Gitee..." -ForegroundColor Cyan
$previousTerminalPrompt = $env:GIT_TERMINAL_PROMPT
$env:GIT_TERMINAL_PROMPT = "0"
git -c http.lowSpeedLimit=1 -c http.lowSpeedTime=60 `
  push $giteePushUrl refs/heads/main:refs/heads/main --tags
$pushExitCode = $LASTEXITCODE
$env:GIT_TERMINAL_PROMPT = $previousTerminalPrompt
if ($pushExitCode -ne 0) {
  throw "git push to Gitee failed with exit code $pushExitCode"
}
Write-Host "[ok] Code and tags mirrored." -ForegroundColor Green

if ($CodeOnly) {
  exit 0
}
if (-not $Tag) {
  throw "Tag is required unless -CodeOnly is used."
}
if ($Tag -notmatch '^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$') {
  throw "Release tag must look like vX.Y.Z."
}

if ($FromGitHub) {
  $downloadRoot = Join-Path $root ".tmp/gitee-release-$Tag"
  New-Item -ItemType Directory -Force -Path $downloadRoot | Out-Null
  Write-Host "[download] Fetch $Tag assets from GitHub..." -ForegroundColor Cyan
  gh release download $Tag --repo kelongyan/Kite --dir $downloadRoot --clobber
  if ($LASTEXITCODE -ne 0) {
    throw "gh release download failed with exit code $LASTEXITCODE"
  }
  $Assets = Get-ChildItem -LiteralPath $downloadRoot -File |
    Where-Object { $_.Name -notlike "*.sha256" } |
    Select-Object -ExpandProperty FullName

  if (-not $NotesFile) {
    $release = gh release view $Tag --repo kelongyan/Kite --json body | ConvertFrom-Json
    if (-not $release.body) {
      throw "GitHub release $Tag has no release body."
    }
    $NotesFile = Join-Path $downloadRoot "release-notes.md"
    [IO.File]::WriteAllText($NotesFile, $release.body, [Text.UTF8Encoding]::new($false))
  }
}

if ($Assets.Count -eq 0) {
  throw "No release assets were provided."
}
if (-not $NotesFile -or -not (Test-Path -LiteralPath $NotesFile)) {
  throw "NotesFile is required and must exist."
}

$limitBytes = 100MB
foreach ($asset in $Assets) {
  $resolved = (Resolve-Path -LiteralPath $asset).Path
  $size = (Get-Item -LiteralPath $resolved).Length
  if ($size -gt $limitBytes) {
    throw "Gitee attachment limit is 100 MB: $resolved is $([math]::Round($size / 1MB, 1)) MB"
  }
}

Write-Host "[release] Find or create $Tag..." -ForegroundColor Cyan
$releaseList = & $curl -sS --max-time 60 "$api/releases?access_token=$Token&per_page=100&direction=desc" |
  ConvertFrom-Json
if ($LASTEXITCODE -ne 0) {
  throw "Failed to query Gitee releases."
}

$release = $releaseList | Where-Object { $_.tag_name -eq $Tag } | Select-Object -First 1
if (-not $release) {
  $tagCommit = (git rev-list -n 1 $Tag).Trim()
  if (-not $tagCommit) {
    throw "Local tag $Tag does not exist."
  }

  $createArgs = @(
    "-sS", "--max-time", "60", "-X", "POST",
    "$api/releases",
    "-F", "access_token=$Token",
    "-F", "tag_name=$Tag",
    "-F", "target_commitish=$tagCommit",
    "-F", "name=Kite $Tag",
    "-F", "body=<$NotesFile;type=text/markdown;charset=utf-8",
    "-F", "prerelease=false"
  )
  $release = & $curl @createArgs | ConvertFrom-Json
  if (-not $release.id) {
    throw "Failed to create Gitee release: $($release | ConvertTo-Json -Depth 4)"
  }
  Write-Host "[ok] Created Gitee release $Tag (id $($release.id))." -ForegroundColor Green
} else {
  Write-Host "[sync] Reusing Gitee release $Tag (id $($release.id))." -ForegroundColor Yellow
}

$finalBeforeUpload = & $curl -sS --max-time 60 "$api/releases/$($release.id)?access_token=$Token" |
  ConvertFrom-Json
$existing = @{}
foreach ($asset in @($finalBeforeUpload.assets)) {
  if ($asset.name) {
    $existing[$asset.name] = $true
  }
}

$sidecarRoot = Join-Path ([IO.Path]::GetTempPath()) "kite-gitee-$Tag"
New-Item -ItemType Directory -Force -Path $sidecarRoot | Out-Null

foreach ($asset in $Assets) {
  $resolved = (Resolve-Path -LiteralPath $asset).Path
  $name = Split-Path $resolved -Leaf
  $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $resolved).Hash.ToLowerInvariant()
  $sidecar = Join-Path $sidecarRoot "$name.sha256"
  [IO.File]::WriteAllText(
    $sidecar,
    "$hash  $name",
    [Text.Encoding]::ASCII
  )

  foreach ($upload in @(
    @{ Path = $resolved; Name = $name },
    @{ Path = $sidecar; Name = "$name.sha256" }
  )) {
    if ($existing.ContainsKey($upload.Name)) {
      Write-Host "[skip] $($upload.Name) already exists." -ForegroundColor DarkGray
      continue
    }
    Write-Host "[upload] $($upload.Name)..." -ForegroundColor Cyan
    $response = & $curl -sS --max-time 900 -X POST `
      "$api/releases/$($release.id)/attach_files" `
      -F "access_token=$Token" `
      -F "file=@$($upload.Path)" | ConvertFrom-Json
    if (-not $response.id) {
      throw "Upload failed for $($upload.Name): $($response | ConvertTo-Json -Depth 4)"
    }
  }
}

$final = & $curl -sS --max-time 60 "$api/releases/$($release.id)?access_token=$Token" |
  ConvertFrom-Json
Write-Host "[done] Gitee release $Tag assets:" -ForegroundColor Green
$final.assets | ForEach-Object { Write-Host "  $($_.browser_download_url)" }
