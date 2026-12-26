# 一键安全更新墨笺 Windows 桌面端（防目录嵌套 + SHA-256 校验 + 防降级 + 自动回滚 + 保护 data/ 与签名密钥）
param(
  [string]$MirrorPrefix = '',
  [string]$ZipPath = '',
  [string]$ExpectedSha256 = '',
  [int]$Port = 3780,
  [int]$WaitPid = 0,
  [string]$TargetRoot = '',
  [switch]$NoRestart
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch { }

function Compare-MojianSemver([string]$a, [string]$b) {
  $pa = ($a -replace '^[vV]', '') -split '\.' | ForEach-Object { [int]($_ -replace '[^\d].*', '') }
  $pb = ($b -replace '^[vV]', '') -split '\.' | ForEach-Object { [int]($_ -replace '[^\d].*', '') }
  for ($i = 0; $i -lt 3; $i++) {
    $va = if ($i -lt $pa.Count) { $pa[$i] } else { 0 }
    $vb = if ($i -lt $pb.Count) { $pb[$i] } else { 0 }
    if ($va -lt $vb) { return -1 }
    if ($va -gt $vb) { return 1 }
  }
  return 0
}

function Test-TrustedUrl([string]$urlStr, [bool]$allowMirror, [string]$mirrorHost, [string]$sha) {
  $u = [Uri]$urlStr
  if ($u.Scheme -ne 'https') { throw "更新地址必须使用 https://：$urlStr" }
  $h = $u.Host.ToLowerInvariant()
  $isOfficial = ($h -eq 'github.com' -or $h.EndsWith('.githubusercontent.com'))
  $isMirror = $allowMirror -and (-not $mirrorHost -or $h -eq $mirrorHost.ToLowerInvariant())
  if (-not $isOfficial -and -not $isMirror) {
    throw "不受信任的更新源域名：$h"
  }
  if (-not $isOfficial -and $isMirror -and ($sha -notmatch '^[a-f0-9]{64}$')) {
    throw '使用镜像源更新时，必须提供 64 位 SHA-256 校验值。'
  }
}

function Test-ZipMagic([string]$path) {
  if (!(Test-Path -LiteralPath $path)) { return $false }
  $fi = Get-Item -LiteralPath $path
  if ($fi.Length -lt 100) { return $false }
  $fs = [System.IO.File]::OpenRead($path)
  try {
    $b = New-Object byte[] 4
    if ($fs.Read($b, 0, 4) -ne 4) { return $false }
    return ($b[0] -eq 0x50 -and $b[1] -eq 0x4B -and $b[2] -eq 0x03 -and $b[3] -eq 0x04)
  } finally {
    $fs.Dispose()
  }
}

$root = if ($TargetRoot) { (Resolve-Path -LiteralPath $TargetRoot).Path } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
$pkgPath = Join-Path $root 'package.json'
$curVer = if (Test-Path -LiteralPath $pkgPath) { (Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json).version } else { '0.0.0' }

$mirrorHost = ''
$cleanMirror = ''
if ($MirrorPrefix) {
  $cleanMirror = $MirrorPrefix.Trim().TrimEnd('/')
  $mu = [Uri]$cleanMirror
  if ($mu.Scheme -ne 'https') { throw '镜像前缀必须以 https:// 开头。' }
  $mirrorHost = $mu.Host.ToLowerInvariant()
}

$targetVer = ''
$tmpZip = ''
$ownsTmpZip = $false
$shaToVerify = if ($ExpectedSha256) { $ExpectedSha256.Trim().ToLowerInvariant() } else { '' }

if ($ZipPath) {
  Write-Host "[1/6] 使用已校验本地更新包: $ZipPath"
  if (!(Test-Path -LiteralPath $ZipPath)) { throw "找不到本地更新包：$ZipPath" }
  $tmpZip = (Resolve-Path -LiteralPath $ZipPath).Path
  if (!(Test-ZipMagic $tmpZip)) { throw "本地更新包不是有效的 ZIP 文件：$tmpZip" }
} else {
  $metaUrl = if ($cleanMirror) { "$cleanMirror/https://raw.githubusercontent.com/Moiradimension/mojian/main/release.json" } else { 'https://raw.githubusercontent.com/Moiradimension/mojian/main/release.json' }
  Test-TrustedUrl $metaUrl ([bool]$cleanMirror) $mirrorHost '0'.PadLeft(64, '0')
  Write-Host '[1/6] 查询最新版本...'
  $meta = Invoke-RestMethod -Uri $metaUrl -TimeoutSec 15
  $targetVer = ([string]$meta.version).Trim() -replace '^[vV]', ''
  Write-Host "当前版本: v$curVer  最新版本: v$targetVer"
  if ((Compare-MojianSemver $curVer $targetVer) -ge 0) {
    Write-Host '当前已是最新版本（或高于远端版本），无需更新。'
    exit 0
  }
  $zipUrl = [string]$meta.winAsset.url
  if ($cleanMirror) { $zipUrl = "$cleanMirror/$zipUrl" }
  if (-not $shaToVerify -and $meta.winAsset.sha256) {
    $shaToVerify = ([string]$meta.winAsset.sha256).Trim().ToLowerInvariant()
  }
  Test-TrustedUrl $zipUrl ([bool]$cleanMirror) $mirrorHost $shaToVerify
  $tmpZip = Join-Path $env:TEMP "mojian-win-$targetVer-$(Get-Random).zip"
  $ownsTmpZip = $true
  Write-Host "[2/6] 下载便携包: $zipUrl"
  Invoke-WebRequest -Uri $zipUrl -OutFile $tmpZip -TimeoutSec 120
  if (!(Test-ZipMagic $tmpZip)) {
    Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue
    throw '下载的文件不是有效 ZIP 压缩包，已中止更新。'
  }
}

Write-Host '[3/6] 校验更新包完整性 (SHA-256)...'
if ($shaToVerify -match '^[a-f0-9]{64}$') {
  $actualSha = (Get-FileHash -Path $tmpZip -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualSha -ne $shaToVerify) {
    if ($ownsTmpZip) { Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue }
    throw "SHA-256 校验失败！预期 $shaToVerify，实际 $actualSha，已中止更新。"
  }
  Write-Host "SHA-256 校验通过: $($actualSha.Substring(0, 16))..."
} elseif ($cleanMirror) {
  if ($ownsTmpZip) { Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue }
  throw '使用镜像源更新时，必须提供 winAsset.sha256 校验值。'
}

# 解压并校验结构（兼容有无顶层目录包裹）
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$tmpDir = Join-Path $env:TEMP "mojian-win-unpack-$stamp-$(Get-Random)"
$rollbackDir = Join-Path $env:TEMP "mojian-win-rollback-$stamp"
try {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [System.IO.Compression.ZipFile]::ExtractToDirectory($tmpZip, $tmpDir)

  $unpackRoot = $tmpDir
  if (!(Test-Path -LiteralPath (Join-Path $unpackRoot 'package.json'))) {
    $subDirs = @(Get-ChildItem -LiteralPath $tmpDir -Directory)
    if ($subDirs.Count -eq 1 -and (Test-Path -LiteralPath (Join-Path $subDirs[0].FullName 'package.json'))) {
      $unpackRoot = $subDirs[0].FullName
    } else {
      throw '压缩包结构异常：未找到 package.json，已中止替换。'
    }
  }
  $newVer = (Get-Content -LiteralPath (Join-Path $unpackRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
  if ($newVer -and (Compare-MojianSemver $curVer $newVer) -ge 0) {
    Write-Host "目标包版本 v$newVer 不高于当前版本 v$curVer，拒绝降级/重复覆盖。"
    if ($ownsTmpZip) { Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue }
    Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue
    exit 0
  }

  Write-Host "[4/6] 停止旧进程 (端口 $Port) 并备份本地数据..."
  try {
    Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/shutdown" -ContentType 'application/json' -Body '{}' -TimeoutSec 2 | Out-Null
  } catch { }
  if ($WaitPid -gt 0) {
    for ($i = 0; $i -lt 25; $i++) {
      $p = Get-Process -Id $WaitPid -ErrorAction SilentlyContinue
      if (-not $p) { break }
      Start-Sleep -Milliseconds 250
    }
  }
  if (-not $TargetRoot) {
    Get-Process -Name '墨笺' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 450
  }

  $dataDir = Join-Path $root 'data'
  if (Test-Path -LiteralPath $dataDir) {
    $bkDst = Join-Path $env:TEMP "mojian-data-backup-$stamp"
    Copy-Item -LiteralPath $dataDir -Destination $bkDst -Recurse -Force
    Write-Host "已备份 data/ 至: $bkDst"
    # 清理超过 5 份的旧临时 data 备份
    Get-ChildItem -LiteralPath $env:TEMP -Directory -Filter 'mojian-data-backup-*' -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -Skip 5 |
      ForEach-Object { Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue }
  }

  Write-Host '[5/6] 替换程序文件（保留 data/ 与签名密钥）...'
  $items = @('public', 'desktop', 'package.json', 'README.md', 'server.mjs', '墨笺.exe', '启动墨笺.cmd', '更新桌面端.ps1', '放行防火墙.ps1')
  $dirItems = @('public', 'desktop')

  # 先把旧程序文件备到回滚目录
  New-Item -ItemType Directory -Force -Path $rollbackDir | Out-Null
  foreach ($item in $items) {
    $dst = Join-Path $root $item
    if (Test-Path -LiteralPath $dst) {
      Copy-Item -LiteralPath $dst -Destination (Join-Path $rollbackDir $item) -Recurse -Force
    }
  }

  try {
    foreach ($item in $items) {
      $src = Join-Path $unpackRoot $item
      if (!(Test-Path -LiteralPath $src)) { continue }
      $dst = Join-Path $root $item
      if ($dirItems -contains $item) {
        # 严格平铺替换目录内容，绝不生成 public\public 或 desktop\desktop！
        if (Test-Path -LiteralPath $dst) {
          Get-ChildItem -LiteralPath $dst -Force -ErrorAction SilentlyContinue | ForEach-Object {
            Remove-Item -LiteralPath $_.FullName -Recurse -Force
          }
        } else {
          New-Item -ItemType Directory -Force -Path $dst | Out-Null
        }
        Copy-Item -Path (Join-Path $src '*') -Destination $dst -Recurse -Force
      } else {
        Copy-Item -LiteralPath $src -Destination $dst -Force
      }
    }
  } catch {
    Write-Warning "替换过程出错，正在从 $rollbackDir 自动回滚..."
    foreach ($item in $items) {
      $rb = Join-Path $rollbackDir $item
      if (!(Test-Path -LiteralPath $rb)) { continue }
      $dst = Join-Path $root $item
      if ($dirItems -contains $item) {
        if (Test-Path -LiteralPath $dst) {
          Get-ChildItem -LiteralPath $dst -Force -ErrorAction SilentlyContinue | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue
        } else {
          New-Item -ItemType Directory -Force -Path $dst | Out-Null
        }
        Copy-Item -Path (Join-Path $rb '*') -Destination $dst -Recurse -Force
      } else {
        Copy-Item -LiteralPath $rb -Destination $dst -Force
      }
    }
    throw
  }

  # 清理临时回滚目录
  Remove-Item -Recurse -Force $rollbackDir -ErrorAction SilentlyContinue
  Write-Host "[6/6] 已安全更新到 v$newVer！"
  if (-not $NoRestart) {
    $exePath = Join-Path $root '墨笺.exe'
    if (Test-Path -LiteralPath $exePath) {
      Start-Process -FilePath $exePath -WorkingDirectory $root
      Write-Host '已重新启动 墨笺.exe。'
    }
  }
} finally {
  if ($ownsTmpZip -and $tmpZip) { Remove-Item -Force $tmpZip -ErrorAction SilentlyContinue }
  if (Test-Path -LiteralPath $tmpDir) { Remove-Item -Recurse -Force $tmpDir -ErrorAction SilentlyContinue }
  # 清理旧的临时回滚目录
  Get-ChildItem -LiteralPath $env:TEMP -Directory -Filter 'mojian-win-rollback-*' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -Skip 3 |
    ForEach-Object { Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue }
}
