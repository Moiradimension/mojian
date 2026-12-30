# 为墨笺局域网 / 手机热点同步放行 Windows 防火墙（同时允许 Private 专用与 Public 公用网络）
$ErrorActionPreference = 'Stop'

$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  Write-Host '需要管理员权限来配置 Windows 防火墙，正在申请提权...'
  Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -File `"$($MyInvocation.MyCommand.Path)`""
  exit 0
}

# 1) 优先读取正在运行 server.mjs 的 node.exe 实际路径（兼容自定义盘符如 D:\Program Files\nodejs\node.exe）
$nodeExe = ''
$scriptDir = $PSScriptRoot.TrimEnd('\', '/')
$serverPattern = '(?:^|[\s"])' + [regex]::Escape($scriptDir) + '[\\/]server\.mjs(?=["\s]|$)'
try {
  $runningNode = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -match $serverPattern -and $_.ExecutablePath } |
    Select-Object -First 1
  if ($runningNode -and (Test-Path -LiteralPath $runningNode.ExecutablePath)) {
    $nodeExe = $runningNode.ExecutablePath
    Write-Host "已从运行中的墨笺服务检测到 Node: $nodeExe"
  }
} catch { }

# 2) 回退到 PATH 与常见安装目录（含 C:\ 与 D:\）
if (-not $nodeExe) {
  $cmdNode = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($cmdNode -and $cmdNode.Source) { $nodeExe = $cmdNode.Source }
}
if (-not $nodeExe) {
  $candidates = @(
    'C:\App\nodejs\node.exe',
    'C:\Program Files\nodejs\node.exe',
    'C:\Program Files (x86)\nodejs\node.exe',
    'D:\Program Files\nodejs\node.exe',
    'D:\nodejs\node.exe'
  )
  foreach ($cand in $candidates) {
    if (Test-Path -LiteralPath $cand) { $nodeExe = $cand; break }
  }
}
if (-not $nodeExe) {
  throw '未找到 node.exe，请先安装 Node.js 18+（或先启动墨笺再运行本脚本）。'
}

Write-Host "使用 Node 可执行文件: $nodeExe"

foreach ($ruleName in @('墨笺同步服务 (TCP 3780)', '墨笺自动发现 (UDP 3781)', '墨笺同步服务 (node.exe 回退端口)')) {
  Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule -ErrorAction SilentlyContinue
}

New-NetFirewallRule -DisplayName '墨笺同步服务 (TCP 3780)' `
  -Direction Inbound -Action Allow -Protocol TCP -LocalPort 3780,3782-3790 `
  -Program $nodeExe -Profile Private,Public | Out-Null

New-NetFirewallRule -DisplayName '墨笺自动发现 (UDP 3781)' `
  -Direction Inbound -Action Allow -Protocol UDP -LocalPort 3781 `
  -Program $nodeExe -Profile Private,Public | Out-Null

Write-Host '已成功放行 Private（专用）与 Public（公用）网络下的 TCP 3780 / 3782-3790 与 UDP 3781！'
Write-Host '提示：手机热点切换后点击手机端「自动发现电脑（支持热点）」即可连接。'
Read-Host '按回车键关闭'
