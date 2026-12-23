# 一键安全更新墨笺 Windows 桌面端（自动备份 data/ 目录，绝不覆盖你的稿件）
param(
  [string]$MirrorPrefix = ''
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$metaUrl = if ($MirrorPrefix) { "$($MirrorPrefix.TrimEnd('/'))/https://raw.githubusercontent.com/Moiradimension/mojian/main/release.json" } else { 'https://raw.githubusercontent.com/Moiradimension/mojian/main/release.json' }

Write-Host '[1/5] 查询最新版本...'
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

Write-Host "[2/5] 下载便携包: $zipUrl"
Invoke-WebRequest -Uri $zipUrl -OutFile $tmpZip -TimeoutSec 120

Write-Host '[3/5] 备份本地数据目录 (data/)...'
$dataDir = Join-Path $root 'data'
if (Test-Path $dataDir) {
  $bkDst = Join-Path $env:TEMP "mojian-data-backup-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
  Copy-Item -Recurse -Force $dataDir $bkDst
  Write-Host "已备份至: $bkDst"
}

Write-Host '[4/5] 停止运行中的墨笺进程并替换程序文件...'
Get-Process -Name '墨笺' -ErrorAction SilentlyContinue | Stop-Process -Force
Start-Sleep -Milliseconds 600
Add-Type -AssemblyName System.IO.Compression.FileSystem
[System.IO.Compression.ZipFile]::ExtractToDirectory($tmpZip, $tmpDir)
foreach ($item in @('public', 'desktop', 'package.json', 'README.md', 'server.mjs', '墨笺.exe', '启动墨笺.cmd')) {
  $src = Join-Path $tmpDir $item
  if (Test-Path $src) {
    Copy-Item -Recurse -Force $src (Join-Path $root $item)
  }
}

Write-Host "[5/5] 已更新到 v$($meta.version)，正在重启墨笺..."
Start-Process -FilePath (Join-Path $root '墨笺.exe')
Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue
Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue
