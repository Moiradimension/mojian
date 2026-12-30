# 一键安全更新墨笺 Windows 桌面端（日志留档 + 文件锁重试 + 防目录嵌套 + SHA-256 校验 + 防降级 + 自动回滚 + 重启健康检查 + 保护 data/ 与签名密钥）
param(
  [string]$MirrorPrefix = '',
  [string]$ZipPath = '',
  [string]$ExpectedSha256 = '',
  [int]$Port = 3780,
  [int]$WaitPid = 0,
  [string]$TargetRoot = '',
  [switch]$NoRestart,
  [switch]$CleanupZip,
  [switch]$VerifyHealth,
  [int]$HealthTimeoutSec = 25,
  [switch]$NoPopup,
  [string]$LogPath = ''
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
} catch { }

if (-not $LogPath) {
  $LogPath = Join-Path $env:TEMP 'mojian-update.log'
}

function Write-UpdateLog([string]$msg, [string]$level = 'INFO') {
  $ts = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
  $line = "[$ts] [$level] $msg"
  Write-Host $line
  try {
    $parent = Split-Path -Parent $LogPath
    if ($parent -and !(Test-Path -LiteralPath $parent)) {
      New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
    [System.IO.File]::AppendAllText($LogPath, $line + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false)))
  } catch { }
}

function Show-UpdateErrorPopup([string]$message) {
  if ($NoPopup) { return }
  try {
    Add-Type -AssemblyName System.Windows.Forms
    [System.Windows.Forms.MessageBox]::Show(
      "$message`n`n详细日志：$LogPath",
      '墨笺 · 桌面端自动更新失败',
      [System.Windows.Forms.MessageBoxButtons]::OK,
      [System.Windows.Forms.MessageBoxIcon]::Error
    ) | Out-Null
  } catch { }
}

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

function Expand-UpdateZip([string]$tmpZip, [string]$tmpDir) {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $tmpDirFull = [System.IO.Path]::GetFullPath($tmpDir).TrimEnd([System.IO.Path]::DirectorySeparatorChar) + [System.IO.Path]::DirectorySeparatorChar
  [System.IO.Directory]::CreateDirectory($tmpDirFull) | Out-Null
  $archive = [System.IO.Compression.ZipFile]::OpenRead($tmpZip)
  try {
    $buffer = New-Object byte[] 65536
    [long]$remaining = 300MB
    foreach ($entry in $archive.Entries) {
      $destPath = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($tmpDirFull, $entry.FullName))
      if (!$destPath.StartsWith($tmpDirFull, [System.StringComparison]::OrdinalIgnoreCase) -or
          [System.IO.Path]::IsPathRooted($entry.FullName) -or $entry.FullName.Contains(':')) {
        throw "检测到非法压缩包路径 (Zip Slip): $($entry.FullName)"
      }
      if ($entry.Length -gt $remaining) { throw '更新包解压后超过 300MB。' }
      if ($entry.FullName -match '[\\/]$') {
        if ($entry.Length -ne 0) { throw "压缩包目录项异常: $($entry.FullName)" }
        [System.IO.Directory]::CreateDirectory($destPath) | Out-Null
        continue
      }
      [System.IO.Directory]::CreateDirectory([System.IO.Path]::GetDirectoryName($destPath)) | Out-Null
      $source = $entry.Open()
      try {
        $dest = [System.IO.File]::Open($destPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write)
        try {
          # 同时限制实际写入字节，不能仅依赖 ZIP 目录声明的长度。
          while (($count = $source.Read($buffer, 0, $buffer.Length)) -gt 0) {
            $remaining -= $count
            if ($remaining -lt 0) { throw '更新包解压后超过 300MB。' }
            $dest.Write($buffer, 0, $count)
          }
          if ($dest.Length -ne $entry.Length) { throw "压缩包文件长度异常: $($entry.FullName)" }
        } finally { $dest.Dispose() }
      } finally { $source.Dispose() }
    }
  } finally { $archive.Dispose() }
}

function Copy-WithRetry([string]$src, [string]$dst, [bool]$isDir, [int]$maxRetries = 8, [int]$delayMs = 300) {
  for ($attempt = 1; $attempt -le $maxRetries; $attempt++) {
    try {
      if ($isDir) {
        if (Test-Path -LiteralPath $dst) {
          Get-ChildItem -LiteralPath $dst -Force -ErrorAction Stop | ForEach-Object {
            Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction Stop
          }
        } else {
          New-Item -ItemType Directory -Force -Path $dst | Out-Null
        }
        Get-ChildItem -LiteralPath $src -Force | ForEach-Object {
          Copy-Item -LiteralPath $_.FullName -Destination $dst -Recurse -Force -ErrorAction Stop
        }
      } else {
        Copy-Item -LiteralPath $src -Destination $dst -Force -ErrorAction Stop
      }
      if ($attempt -gt 1) {
        Write-UpdateLog "文件重试成功（第 $attempt 次）: $dst"
      }
      return
    } catch {
      if ($attempt -ge $maxRetries) {
        throw "覆盖失败（已重试 $maxRetries 次）: $dst — $($_.Exception.Message)"
      }
      Write-UpdateLog "检测到临时文件锁，第 $attempt/$maxRetries 次重试 ($($delayMs)ms 后): $dst — $($_.Exception.Message)" 'WARN'
      Start-Sleep -Milliseconds $delayMs
    }
  }
}

function Restore-FromRollback([string]$rollbackDir, [string]$root, [string[]]$items, [string[]]$dirItems, [hashtable]$preExisting) {
  Write-UpdateLog "正在从回滚备份恢复旧版本：$rollbackDir" 'WARN'
  $failedItems = @()
  foreach ($item in $items) {
    $rb = Join-Path $rollbackDir $item
    $dst = Join-Path $root $item
    try {
      if ($preExisting[$item] -eq $true) {
        if (!(Test-Path -LiteralPath $rb)) { throw "缺少回滚备份：$rb" }
        Copy-WithRetry $rb $dst ($dirItems -contains $item) 6 250
      } elseif ($preExisting[$item] -eq $false -and (Test-Path -LiteralPath $dst)) {
        Remove-Item -LiteralPath $dst -Recurse -Force -ErrorAction Stop
      }
    } catch {
      $failedItems += $item
      Write-UpdateLog "回滚项失败：$item — $($_.Exception.Message)" 'ERROR'
    }
  }
  return $failedItems
}

function Wait-ForServerVersion([int]$port, [string]$expectedVer, [int]$timeoutSec, [long]$launchTs) {
  $statusPath = Join-Path $env:TEMP 'mojian-desktop-port.json'
  $deadline = [DateTime]::UtcNow.AddSeconds([Math]::Max(3, $timeoutSec))
  Add-Type -AssemblyName System.Net.Http
  $handler = New-Object System.Net.Http.HttpClientHandler
  $handler.UseProxy = $false
  $handler.AllowAutoRedirect = $false
  $client = [System.Net.Http.HttpClient]::new($handler)
  try {
    $client.Timeout = [TimeSpan]::FromSeconds(2)
    $probeFallbacks = $false
    while ([DateTime]::UtcNow -lt $deadline) {
      $ports = @($port)
      try {
        $status = Get-Content -LiteralPath $statusPath -Raw -Encoding UTF8 -ErrorAction Stop | ConvertFrom-Json
        $activePort = [int]$status.port
        if ([long]$status.startedAt -ge ($launchTs - 2000) -and $activePort -ge 3780 -and $activePort -le 3790) {
          $ports += $activePort
        }
      } catch { } # 启动器可能尚未写完状态文件
      if ($probeFallbacks) { $ports += @(3780) + (3782..3790) }

      # 并发探测，避免多个未监听端口串行超时耗尽健康检查时间。
      $probes = [ordered]@{}
      foreach ($candidate in ($ports | Select-Object -Unique)) {
        $probes["$candidate"] = $client.GetStringAsync("http://127.0.0.1:$candidate/api/ping")
      }
      foreach ($candidate in $probes.Keys) {
        try {
          $resp = $probes[$candidate].GetAwaiter().GetResult() | ConvertFrom-Json
          if ($resp.ok -and $resp.app -eq 'mojian' -and $resp.version -and
              (Compare-MojianSemver ([string]$resp.version) $expectedVer) -ge 0) {
            Write-UpdateLog "健康检查通过：127.0.0.1:$candidate 已运行 v$($resp.version)"
            return $true
          }
        } catch { }
      }
      if ($probeFallbacks) { Start-Sleep -Milliseconds 400 }
      $probeFallbacks = $true
    }
    return $false
  } finally { $client.Dispose() }
}

$tmpDir = ''
$tmpZip = ''
$ownsTmpZip = $false
$rollbackDir = ''
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'

try {
  Write-UpdateLog "===== 墨笺桌面端更新开始 (Port=$Port WaitPid=$WaitPid CleanupZip=$CleanupZip NoRestart=$NoRestart VerifyHealth=$VerifyHealth) ====="
  $root = if ($TargetRoot) { (Resolve-Path -LiteralPath $TargetRoot).Path } else { Split-Path -Parent $MyInvocation.MyCommand.Path }
  $pkgPath = Join-Path $root 'package.json'
  $curVer = if (Test-Path -LiteralPath $pkgPath) { (Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8 | ConvertFrom-Json).version } else { '0.0.0' }
  Write-UpdateLog "目标目录: $root  当前版本: v$curVer"

  $mirrorHost = ''
  $cleanMirror = ''
  if ($MirrorPrefix) {
    $cleanMirror = $MirrorPrefix.Trim().TrimEnd('/')
    $mu = [Uri]$cleanMirror
    if ($mu.Scheme -ne 'https') { throw '镜像前缀必须以 https:// 开头。' }
    $mirrorHost = $mu.Host.ToLowerInvariant()
  }

  $targetVer = ''
  $shaToVerify = if ($ExpectedSha256) { $ExpectedSha256.Trim().ToLowerInvariant() } else { '' }

  if ($ZipPath) {
    Write-UpdateLog "[1/6] 使用已校验本地更新包: $ZipPath"
    if (!(Test-Path -LiteralPath $ZipPath)) { throw "找不到本地更新包：$ZipPath" }
    $tmpZip = (Resolve-Path -LiteralPath $ZipPath).Path
    if (!(Test-ZipMagic $tmpZip)) { throw "本地更新包不是有效的 ZIP 文件：$tmpZip" }
  } else {
    $metaUrl = if ($cleanMirror) { "$cleanMirror/https://raw.githubusercontent.com/Moiradimension/mojian/main/release.json" } else { 'https://raw.githubusercontent.com/Moiradimension/mojian/main/release.json' }
    Test-TrustedUrl $metaUrl ([bool]$cleanMirror) $mirrorHost ('0'.PadLeft(64, '0'))
    Write-UpdateLog '[1/6] 查询最新版本...'
    $meta = Invoke-RestMethod -Uri $metaUrl -TimeoutSec 15
    $targetVer = ([string]$meta.version).Trim() -replace '^[vV]', ''
    Write-UpdateLog "当前版本: v$curVer  最新版本: v$targetVer"
    if ((Compare-MojianSemver $curVer $targetVer) -ge 0) {
      Write-UpdateLog '当前已是最新版本（或高于远端版本），无需更新。'
      exit 0
    }
    $zipUrl = [string]$meta.winAsset.url
    if ($cleanMirror) { $zipUrl = "$cleanMirror/$zipUrl" }
    if (-not $shaToVerify -and $meta.winAsset.sha256) {
      $shaToVerify = ([string]$meta.winAsset.sha256).Trim().ToLowerInvariant()
    }
    Test-TrustedUrl $zipUrl ([bool]$cleanMirror) $mirrorHost $shaToVerify
    $tmpZip = Join-Path $env:TEMP "mojian-win-update-$targetVer-$(Get-Random).zip"
    $ownsTmpZip = $true
    Write-UpdateLog "[2/6] 下载便携包: $zipUrl"
    Invoke-WebRequest -Uri $zipUrl -OutFile $tmpZip -TimeoutSec 120
    if (!(Test-ZipMagic $tmpZip)) {
      throw '下载的文件不是有效 ZIP 压缩包，已中止更新。'
    }
  }

  Write-UpdateLog '[3/6] 校验更新包完整性 (SHA-256)...'
  if ($shaToVerify -match '^[a-f0-9]{64}$') {
    $actualSha = (Get-FileHash -LiteralPath $tmpZip -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualSha -ne $shaToVerify) {
      throw "SHA-256 校验失败！预期 $shaToVerify，实际 $actualSha，已中止更新。"
    }
    Write-UpdateLog "SHA-256 校验通过: $($actualSha.Substring(0, 16))..."
  } elseif ($cleanMirror) {
    throw '使用镜像源更新时，必须提供 winAsset.sha256 校验值。'
  }

  # 解压并校验结构（兼容有无顶层目录包裹）
  $transactionId = [guid]::NewGuid().ToString('N')
  $tmpDir = Join-Path $env:TEMP "mojian-win-unpack-$stamp-$transactionId"
  $rollbackDir = Join-Path $env:TEMP "mojian-win-rollback-$stamp-$transactionId"
  Expand-UpdateZip $tmpZip $tmpDir

  $unpackRoot = $tmpDir
  if (!(Test-Path -LiteralPath (Join-Path $unpackRoot 'package.json'))) {
    $subDirs = @(Get-ChildItem -LiteralPath $tmpDir -Directory)
    if ($subDirs.Count -eq 1 -and (Test-Path -LiteralPath (Join-Path $subDirs[0].FullName 'package.json'))) {
      $unpackRoot = $subDirs[0].FullName
    } else {
      throw '压缩包结构异常：未找到 package.json，已中止替换。'
    }
  }
  $dirItems = @('public', 'desktop')
  foreach ($item in $dirItems) {
    if (!(Test-Path -LiteralPath (Join-Path $unpackRoot $item) -PathType Container)) {
      throw "更新包缺少必要目录：$item"
    }
  }
  $requiredFiles = @('package.json', 'public\index.html')
  foreach ($item in @('server.mjs', '墨笺.exe', '更新桌面端.ps1', 'desktop\MojianDesktop.cs')) {
    if (Test-Path -LiteralPath (Join-Path $root $item)) { $requiredFiles += $item }
  }
  foreach ($item in $requiredFiles) {
    if (!(Test-Path -LiteralPath (Join-Path $unpackRoot $item) -PathType Leaf)) {
      throw "更新包缺少必要文件：$item"
    }
  }
  $newVer = (Get-Content -LiteralPath (Join-Path $unpackRoot 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json).version
  if (!$newVer) { throw '更新包 package.json 缺少版本号。' }
  if ((Compare-MojianSemver $curVer $newVer) -ge 0) {
    Write-UpdateLog "目标包版本 v$newVer 不高于当前版本 v$curVer，拒绝降级/重复覆盖。"
    exit 0
  }

  Write-UpdateLog "[4/6] 停止旧进程 (端口 $Port) 并备份本地数据..."
  try {
    $session = Invoke-RestMethod -Method Get -Uri "http://127.0.0.1:$Port/api/local-session" -MaximumRedirection 0 -TimeoutSec 2
    $tok = $session.localToken
    if ($tok) {
      Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$Port/api/shutdown" -Headers @{ 'X-Mojian-Local-Token' = $tok } -ContentType 'application/json' -Body '{}' -MaximumRedirection 0 -TimeoutSec 2 | Out-Null
    }
  } catch { }
  if ($WaitPid -gt 0) {
    for ($i = 0; $i -lt 30; $i++) {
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
    Write-UpdateLog "已备份 data/ 至: $bkDst"
    Get-ChildItem -LiteralPath $env:TEMP -Directory -Filter 'mojian-data-backup-*' -ErrorAction SilentlyContinue |
      Sort-Object LastWriteTime -Descending | Select-Object -Skip 5 |
      ForEach-Object { Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue }
  }

  Write-UpdateLog '[5/6] 替换程序文件（保留 data/ 与签名密钥，支持瞬时文件锁重试）...'
  $items = @('public', 'desktop', 'package.json', 'README.md', 'server.mjs', '墨笺.exe', '启动墨笺.cmd', '更新桌面端.ps1', '放行防火墙.ps1')
  $preExisting = @{}
  New-Item -ItemType Directory -Path $rollbackDir | Out-Null
  foreach ($item in $items) {
    $dst = Join-Path $root $item
    $preExisting[$item] = Test-Path -LiteralPath $dst
    if ($preExisting[$item]) {
      Copy-WithRetry $dst (Join-Path $rollbackDir $item) ($dirItems -contains $item)
    }
  }

  $startedProcess = $null
  $exePath = Join-Path $root '墨笺.exe'
  try {
    foreach ($item in $items) {
      $src = Join-Path $unpackRoot $item
      if (!(Test-Path -LiteralPath $src)) { continue }
      $dst = Join-Path $root $item
      Copy-WithRetry $src $dst ($dirItems -contains $item) 8 300
    }

    $launchTs = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if (-not $NoRestart -and (Test-Path -LiteralPath $exePath)) {
      Write-UpdateLog '[6/6] 重新启动 墨笺.exe 并验证健康状态...'
      $startedProcess = Start-Process -FilePath $exePath -WorkingDirectory $root -ArgumentList @('--preferred-port', "$Port") -PassThru -ErrorAction Stop
    }
    if ($startedProcess -or $VerifyHealth) {
      if (!(Wait-ForServerVersion $Port $newVer $HealthTimeoutSec $launchTs)) {
        throw "重启后健康检查失败：未能在 ${HealthTimeoutSec}s 内确认 v$newVer 启动（首选端口 $Port）。"
      }
    }
  } catch {
    $cause = $_.Exception.Message
    Write-UpdateLog "$cause 正在自动回滚。" 'ERROR'
    if ($startedProcess) {
      try {
        if (!$startedProcess.HasExited) {
          $startedProcess.Kill()
          $startedProcess.WaitForExit(2000) | Out-Null
        }
      } catch { Write-UpdateLog "停止新版进程失败：$($_.Exception.Message)" 'WARN' }
    }
    $failedItems = @(Restore-FromRollback $rollbackDir $root $items $dirItems $preExisting)
    if ($failedItems.Count -gt 0) {
      throw "$cause 回滚未完成，失败项：$($failedItems -join '、')。备份目录：$rollbackDir"
    }
    Write-UpdateLog "已回滚到 v$curVer。" 'WARN'
    if (-not $NoRestart -and $preExisting['墨笺.exe']) {
      try {
        Start-Process -FilePath $exePath -WorkingDirectory $root -ArgumentList @('--preferred-port', "$Port") -ErrorAction Stop
        Write-UpdateLog '已重新拉起回滚后的旧版 墨笺.exe。'
      } catch { throw "$cause 文件已回滚，但旧版启动失败：$($_.Exception.Message)" }
    }
    throw "$cause 已自动回滚到 v$curVer。"
  }

  # 仅在更新与健康检查全部成功后清理回滚目录与临时 zip
  if ($rollbackDir -and (Test-Path -LiteralPath $rollbackDir)) {
    Remove-Item -LiteralPath $rollbackDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  if (($CleanupZip -or $ownsTmpZip) -and $tmpZip -and (Test-Path -LiteralPath $tmpZip)) {
    Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue
    Write-UpdateLog "已清理临时更新包: $tmpZip"
  }
  Write-UpdateLog "[6/6] 已安全更新到 v$newVer！（日志：$LogPath）"
  exit 0
} catch {
  $errMsg = $_.Exception.Message
  Write-UpdateLog "更新失败：$errMsg" 'ERROR'
  Show-UpdateErrorPopup "自动更新遇到问题：$errMsg"
  exit 1
} finally {
  if ($ownsTmpZip -and $tmpZip -and (Test-Path -LiteralPath $tmpZip)) {
    Remove-Item -LiteralPath $tmpZip -Force -ErrorAction SilentlyContinue
  }
  if ($tmpDir -and (Test-Path -LiteralPath $tmpDir)) {
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
  Get-ChildItem -LiteralPath $env:TEMP -Directory -Filter 'mojian-win-rollback-*' -ErrorAction SilentlyContinue |
    Sort-Object LastWriteTime -Descending | Select-Object -Skip 3 |
    ForEach-Object { Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue }
}
