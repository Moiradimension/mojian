param(
  [switch]$Lite
)
$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$sdk = Join-Path $root '.tools\android-sdk'
$bt = Join-Path $sdk 'build-tools\35.0.1'
$androidJar = Join-Path $sdk 'platforms\android-34\android.jar'
$aapt2 = Join-Path $bt 'aapt2.exe'
$d8 = Join-Path $bt 'd8.bat'
$zipalign = Join-Path $bt 'zipalign.exe'
$apksigner = Join-Path $bt 'apksigner.bat'

if (!(Test-Path $androidJar)) { throw "Missing android.jar at $androidJar" }
if (!(Test-Path $aapt2)) { throw "Missing aapt2.exe at $aapt2" }

$androidDir = Join-Path $root 'android'
$build = Join-Path $androidDir 'build'
$assetsWww = Join-Path $build 'assets\www'
$compiledRes = Join-Path $build 'compiled_res'
$genDir = Join-Path $build 'gen'
$objDir = Join-Path $build 'obj'
$dexDir = Join-Path $build 'dex'
$keystore = Join-Path $androidDir 'mojian-release.jks'
$outApk = Join-Path $root '墨笺-MR001.apk'

if (Test-Path $build) { Remove-Item -Recurse -Force $build }
New-Item -ItemType Directory -Force -Path $assetsWww, $compiledRes, $genDir, $objDir, $dexDir | Out-Null

# 1. Copy latest web app assets
Write-Host '[1/6] Syncing web assets into APK bundle...'
Copy-Item -Recurse -Force (Join-Path $root 'public\*') $assetsWww
if ($Lite) {
  Write-Host '      [-Lite] Skipping bundled WOFF2 font for ultra-slim APK...'
  Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $assetsWww 'fonts\*.woff2')
}

# 2. Compile resources with aapt2
Write-Host '[2/6] Compiling Android resources...'
& $aapt2 compile --dir (Join-Path $androidDir 'res') -o "$compiledRes\res.zip"
if ($LASTEXITCODE -ne 0) { throw 'aapt2 compile failed' }

& $aapt2 link `
  -I $androidJar `
  --manifest (Join-Path $androidDir 'AndroidManifest.xml') `
  --java $genDir `
  -o "$build\unsigned.apk" `
  "$compiledRes\res.zip" `
  --auto-add-overlay
if ($LASTEXITCODE -ne 0) { throw 'aapt2 link failed' }

# 3. Compile Java sources (target Java 11 bytecode for d8 compatibility)
Write-Host '[3/6] Compiling MainActivity.java...'
$javaFiles = @(
  Get-ChildItem -Recurse -Path $genDir -Filter '*.java' | Select-Object -ExpandProperty FullName
  Get-ChildItem -Recurse -Path (Join-Path $androidDir 'src') -Filter '*.java' | Select-Object -ExpandProperty FullName
)
& javac --release 11 -encoding UTF-8 -cp $androidJar -d $objDir @javaFiles
if ($LASTEXITCODE -ne 0) { throw 'javac failed' }

# 4. Dex with d8
Write-Host '[4/6] Converting bytecode to classes.dex...'
$classFiles = Get-ChildItem -Recurse -Path $objDir -Filter '*.class' | Select-Object -ExpandProperty FullName
& $d8 --min-api 26 --release --lib $androidJar --output $dexDir @classFiles
if ($LASTEXITCODE -ne 0) { throw 'd8 failed' }

# Inject classes.dex AND assets/www/* with STRICT POSIX forward slashes (required by Android AssetManager!)
Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
$zip = [System.IO.Compression.ZipFile]::Open("$build\unsigned.apk", [System.IO.Compression.ZipArchiveMode]::Update)
$existing = $zip.GetEntry('classes.dex')
if ($existing) { $existing.Delete() }
[System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, "$dexDir\classes.dex", 'classes.dex', [System.IO.Compression.CompressionLevel]::Optimal) | Out-Null

$wwwRoot = (Resolve-Path $assetsWww).Path
$preCompressed = @('.woff2', '.png', '.jpg', '.jpeg', '.webp')
Get-ChildItem -Recurse -File -Path $wwwRoot | ForEach-Object {
  $rel = $_.FullName.Substring($wwwRoot.Length).TrimStart('\', '/').Replace('\', '/')
  $entryName = "assets/www/$rel"
  $old = $zip.GetEntry($entryName)
  if ($old) { $old.Delete() }
  $lvl = if ($preCompressed -contains $_.Extension.ToLowerInvariant()) {
    [System.IO.Compression.CompressionLevel]::NoCompression
  } else {
    [System.IO.Compression.CompressionLevel]::Optimal
  }
  [System.IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip, $_.FullName, $entryName, $lvl) | Out-Null
}
$zip.Dispose()

# 5. Zipalign
Write-Host '[5/6] Aligning APK...'
& $zipalign -f 4 "$build\unsigned.apk" "$build\aligned.apk"
if ($LASTEXITCODE -ne 0) { throw 'zipalign failed' }

# 6. Generate persistent signing keystore (once) & sign APK
Write-Host '[6/6] Signing APK...'
$keytool = (Get-Command keytool -ErrorAction SilentlyContinue).Source
if (!$keytool) {
  $javaCmd = (Get-Command javac -ErrorAction SilentlyContinue).Source
  $jdkCandidates = @(
    $(if ($javaCmd) { Join-Path (Split-Path $javaCmd -Parent) 'keytool.exe' }),
    'C:\Program Files\Java\jdk-21\bin\keytool.exe'
  ) | Where-Object { $_ -and (Test-Path $_) }
  $keytool = $jdkCandidates | Select-Object -First 1
}
if (!$keytool) { throw 'Cannot find keytool.exe' }

$ksAlias = if ($env:MOJIAN_KEY_ALIAS) { $env:MOJIAN_KEY_ALIAS } else { 'mojian' }
if (!$env:MOJIAN_KEYSTORE_PASS) {
  throw 'Please set $env:MOJIAN_KEYSTORE_PASS before signing (kept out of source control for safety).'
}

if (!(Test-Path $keystore)) {
  & $keytool -genkeypair -keystore $keystore -alias $ksAlias `
    -keyalg RSA -keysize 2048 -validity 10000 `
    -storepass:env MOJIAN_KEYSTORE_PASS -keypass:env MOJIAN_KEYSTORE_PASS `
    -dname "CN=MoJian, OU=App, O=MoJian, C=CN" | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'keytool failed' }
}
& $apksigner sign --ks $keystore --ks-pass "env:MOJIAN_KEYSTORE_PASS" --key-pass "env:MOJIAN_KEYSTORE_PASS" --ks-key-alias $ksAlias --out $outApk "$build\aligned.apk"
if ($LASTEXITCODE -ne 0) { throw 'apksigner failed' }

& $apksigner verify --verbose $outApk | Select-Object -First 8
$sizeKb = [math]::Round((Get-Item $outApk).Length / 1KB, 1)
Write-Host "`n[DONE] Built APK: $outApk ($sizeKb KB)"
Write-Host "[NOTE] Please keep android\mojian-release.jks backed up so future APK upgrades preserve phone data."
