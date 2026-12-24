# 一键安全更新墨笺 Windows 桌面端（SHA-256 校验 + 自动备份 data/ 目录，绝不覆盖你的稿件）
param(
  [string]$MirrorPrefix = ''
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$metaUrl = if ($MirrorPrefix) { "$($MirrorPrefix.TrimEnd('/'))/https://raw.githubusercontent.com/Moiradimension/mojian/main/release.json" } else { 'https://raw.githubusercontent.com/Moiradimension/mojian/main/release.json' }

Write-Host '[1/6] 查询最新版本...'
$meta = Invoke-RestMethod -Uri $metaUrl -TimeoutSec 12
$cur = (Get-Content (Join-Path $root 'package.json') -Raw | ConvertFrom-Json).version
Write-Host "当前版本: v$cur  最新版本: v$($meta.version)"
if ($meta.version -eq $cur) {
  Write-Host '已是最新版本，无需更新。'
  exit 0
}

$zipUrl = $meta.winAsset.url
if ($MirrorPrefix) { $zipUrl = "$($MirrorPrefix.TrimEnd('/'))/$zipUrl" }
$tmpZip = Join-Path $env:TEMP "mojian-win-$($meta.version).zip"
$tmpDir = Join-Path $env:TEMP "mojian-win-unpack-$($meta.version)"
if (Test-Path $tmpDir) { Remove-Item -Recurse -Force $tmpDir }

Write-Host "[2/6] 下载便携包: $zipUrl"
Invoke-WebRequest -Uri $zipUrl -OutFile $tmpZip -TimeoutSec 120

Write-Host '[3/6] 校验安装包完整性 (SHA-256)...'
$expectedSha = if ($meta.winAsset.sha256) { ([string]$meta.winAsset.sha256).Trim().ToLowerInvariant() } else { '' }
if ($expectedSha -match '^[a-f0-9]{64}$') {
  $actualSha = (Get-FileHash -Path $tmpZip -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualSha -ne $expectedSha) {
    Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue
    throw "SHA-256 校验失败！预期 $expectedSha，实际 $actualSha，已中止更新。"
  }
  Write-Host "SHA-256 校验通过: $($actualSha.Substring(0, 16))..."
} elseif ($MirrorPrefix) {
  Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue
  throw '使用镜像源更新时，release.json 必须提供 winAsset.sha256 校验值。'
}

Write-Host '[4/6] 备份本地数据目录 (data/)...'
$dataDir = Join-Path $root 'data'
if (Test-Path $dataDir) {
  $bkDst = Join-Path $env:TEMP "mojian-data-backup-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
  Copy-Item -Recurse -Force $dataDir $bkDst
  Write-Host "已备份至: $bkDst"
}

Write-Host '[5/6] 优雅停止运行中的墨笺服务并替换程序文件...'
try {
  Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3780/api/shutdown' -ContentType 'application/json' -Body '{}' -TimeoutSec 2 | Out-Null
  Start-Sleep -Milliseconds 500
} catch { }
Get-Process -Name '墨笺' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 600
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::ExtractToDirectory($tmpZip, $tmpDir)
foreach ($item in @('public', 'desktop', 'package.json', 'README.md', 'server.mjs', '墨笺.exe', '启动墨笺.cmd', '更新桌面端.ps1')) {
  $src = Join-Path $tmpDir $item
  if (Test-Path $src) {
    Copy-Item -Recurse -Force $src (Join-Path $root $item)
  }
}

Write-Host "[6/6] 已更新到 v$($meta.version)，正在重启墨笺..."
Start-Process -FilePath (Join-Path $root '墨笺.exe')
Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue
