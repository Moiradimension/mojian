$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$desktopDir = Join-Path $root 'desktop'
$icoPath = Join-Path $desktopDir 'mojian.ico'
$srcCs = Join-Path $desktopDir 'MojianDesktop.cs'
$outExe = Join-Path $root '墨笺.exe'

if (!(Test-Path $icoPath)) {
  Write-Host '[1/2] Generating multi-resolution mojian.ico from public/icon.svg...'
  $py = (Get-Command python -ErrorAction SilentlyContinue).Source
  if (!$py) { throw 'Python is required to generate mojian.ico' }
  & $py (Join-Path $desktopDir 'make_ico.py')
  if ($LASTEXITCODE -ne 0) { throw 'make_ico.py failed' }
} else {
  Write-Host '[1/2] Reusing existing desktop/mojian.ico...'
}

Write-Host '[2/2] Compiling native Windows desktop app 墨笺.exe...'
$csc = 'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (!(Test-Path $csc)) { throw "csc.exe not found at $csc" }

& $csc /nologo /target:winexe /optimize+ `
  "/win32icon:$icoPath" `
  "/out:$outExe" `
  /r:System.dll `
  /r:System.Drawing.dll `
  /r:System.Windows.Forms.dll `
  /r:System.Web.Extensions.dll `
  $srcCs
if ($LASTEXITCODE -ne 0) { throw 'csc compilation failed' }

$kb = [math]::Round((Get-Item $outExe).Length / 1KB, 1)
Write-Host "[DONE] Built Windows Desktop App: $outExe ($kb KB)"
