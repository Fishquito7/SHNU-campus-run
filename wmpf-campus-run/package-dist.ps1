# Package clean standalone Windows x64 distribution for SHNU-CampusRun
# (Single Wails v2 exe embedding ONLY 3 native helpers; zero Node.js, zero wxapkg-offline,
#  zero yyb-login-service, zero WxapiCapture WeixinJSBridge hooks, zero personal data)
param(
  [string]$HelpersDir = $env:WMPF_HELPERS_DIR,
  [string]$RuntimeDir = $env:WMPF_RUNTIME_DIR
)

$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$AppDir   = $PSScriptRoot
$FeDir    = Join-Path $AppDir 'frontend'
$DistRoot = Join-Path $RepoRoot 'dist'
$StageDir = Join-Path $DistRoot 'SHNU-CampusRun'
$MainGo   = Get-Content -Raw -Encoding UTF8 (Join-Path $AppDir 'cmd\shnu-campus-run\main.go')
$AppVersion = if ($MainGo -match 'appVersion\s*=\s*"([^"]+)"') { $Matches[1] } else { 'dev' }
$ZipName  = "SHNU-CampusRun-v$AppVersion-win-x64.zip"
$ZipPath  = Join-Path $DistRoot $ZipName
$BinDir   = Join-Path $AppDir 'internal\bundle\bin'
$BuildDir = Join-Path $AppDir 'build'

if (-not $HelpersDir) {
  $HelpersDir = Join-Path $RepoRoot 'wmpf-workbench\data\bin\versions\4e46992b9ea3f553'
}
if (-not $RuntimeDir) {
  $RuntimeDir = Join-Path $RepoRoot 'wmpf-workbench\runtime\5.10.7300.414'
}

Write-Output '1/5 Syncing preset waypoints, running TS tests, and building Vite frontend...'
New-Item -ItemType Directory -Force -Path $BuildDir, $BinDir | Out-Null

# Sync canonical WGS-84 preset waypoints from repo routes/
Copy-Item -Force (Join-Path $RepoRoot 'routes\shnu_fengxian_waypoints_wgs84.json') (Join-Path $FeDir 'assets\shnu_fengxian_waypoints_wgs84.json')
if (-not (Test-Path (Join-Path $FeDir 'assets\wmpf-gps-userscript.js'))) {
  throw 'Missing frontend/assets/wmpf-gps-userscript.js'
}

# Ensure the 3 required native helpers are present in internal\bundle\bin
foreach ($exe in @('wmpfhost_integrated.exe', 'wxapkg-dump.exe', 'wmpf-observer.exe')) {
  $dst = Join-Path $BinDir $exe
  if (-not (Test-Path $dst)) {
    $src = Join-Path $HelpersDir $exe
    if (-not (Test-Path $src)) {
      throw "Required helper missing: $dst (and not found in HelpersDir: $src). Pass -HelpersDir or set WMPF_HELPERS_DIR."
    }
    Copy-Item -Force $src $dst
  }
}

Push-Location $FeDir
try {
  if (-not (Test-Path (Join-Path $FeDir 'node_modules'))) {
    npm install --no-audit --no-fund
    if ($LASTEXITCODE -ne 0) { throw "npm install failed ($LASTEXITCODE)" }
  }
  npm test
  if ($LASTEXITCODE -ne 0) { throw "npm test failed ($LASTEXITCODE)" }
  npm run build
  if ($LASTEXITCODE -ne 0) { throw "vite build failed ($LASTEXITCODE)" }
} finally {
  Pop-Location
}

Write-Output '2/5 Running Go tests and building single-process SHNU-CampusRun.exe...'
$ExeOut = Join-Path $BuildDir 'SHNU-CampusRun.exe'
Push-Location $AppDir
try {
  go test -count=1 ./internal/app ./internal/bundle ./internal/config ./internal/cdp ./internal/bridge ./internal/process ./internal/account ./internal/dumpclient ./internal/launch ./internal/hostruntime ./internal/qrlogin ./internal/core
  if ($LASTEXITCODE -ne 0) { throw "go test failed ($LASTEXITCODE)" }
  go build -trimpath -tags production -ldflags '-H windowsgui -s -w' -o $ExeOut ./cmd/shnu-campus-run
  if ($LASTEXITCODE -ne 0) { throw "go build failed ($LASTEXITCODE)" }
} finally {
  Pop-Location
}

Write-Output '3/5 Preparing clean zero-cache staging directory dist\SHNU-CampusRun\...'
if (-not (Test-Path (Join-Path $RuntimeDir 'runtime\flue.dll'))) {
  throw "WMPF Runtime 5.10.7300.414 missing at $RuntimeDir. Pass -RuntimeDir or set WMPF_RUNTIME_DIR."
}
if (Test-Path $StageDir) { Remove-Item -Recurse -Force $StageDir }
New-Item -ItemType Directory -Force -Path $StageDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $StageDir 'routes') | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $StageDir 'runtime\5.10.7300.414') | Out-Null

Copy-Item -Force $ExeOut (Join-Path $StageDir 'SHNU-CampusRun.exe')
Copy-Item -Force (Join-Path $RepoRoot 'routes\shnu_fengxian_2km_gcj02.json') (Join-Path $StageDir 'routes\shnu_fengxian_2km_gcj02.json')

# Apache-2.0 / LGPL-2.1 notices required when redistributing WMPFWorkbench-go + Frida observer
Copy-Item -Force (Join-Path $AppDir 'UPSTREAM_WMPF_LICENSE') (Join-Path $StageDir 'WMPF_LICENSE.txt')
Copy-Item -Force (Join-Path $AppDir 'UPSTREAM_WMPF_NOTICE') (Join-Path $StageDir 'NOTICE')
Copy-Item -Force (Join-Path $AppDir 'THIRD_PARTY_NOTICES.md') (Join-Path $StageDir 'THIRD_PARTY_NOTICES.md')

# Clean WMPF Runtime 5.10.7300.414 directly under runtime\5.10.7300.414\ (native app.Resolve path)
$RtDst = Join-Path $StageDir 'runtime\5.10.7300.414'
foreach ($sub in @('host', 'runtime')) {
  Copy-Item -Recurse -Force (Join-Path $RuntimeDir $sub) (Join-Path $RtDst $sub)
}
foreach ($f in @('file_component.xml', 'README.md')) {
  $p = Join-Path $RuntimeDir $f
  if (Test-Path $p) { Copy-Item -Force $p (Join-Path $RtDst $f) }
}

@'
SHNU-CampusRun · 上海师范大学奉贤校区校园跑桌面助手
============================================================

【快速使用步骤】
1. 将整个压缩包完整解压到纯英文、无特殊符号的本地目录（例如 D:\SHNU-CampusRun，切勿在压缩包内直接双击，尽量避免中文用户名桌面或 OneDrive 同步目录）。
2. 双击运行 SHNU-CampusRun.exe（单可执行文件，无需安装 Node.js 或 Python）。
   - 首次启动会在本目录 data\ 自动释放 3 个内置运行组件，约需 3~5 秒，等待顶部「运行库就绪」和「授权服务」变绿即可。
3. 在左侧「微信扫码登录」点击「生成二维码」，用手机微信扫码并在手机上确认登录。
   - 支持扫码添加多个微信账号并在上方列表切换或移除；凭据仅保存在本机 data\desktop\remote 目录。
4. 在右侧点击「一键拉起小程序并等待登录后开跑」（或先点「仅打开小程序」）。
   - 若该微信是首次使用「体锻打卡」进入学号登录页，程序此时不会注入任何脚本，你可以直接输入学号和密码正常登录。
   - 登录后进入小程序首页，后台会自动挂载跑步引擎；点进跑步页面后（默认已勾选「进跑步页自动点开始」），全程自动跑完 2.05 km、自动经过 4 点打卡并在达标后自动结束提交。

【自定义路线与随机种子说明】
- 默认路线存放在 routes\shnu_fengxian_2km_gcj02.json；每次跑前可点「换新随机种子」保持 4 个打卡点不变、微调配速与横向轨迹细节。
- 自定义路线可点「打开路线文件夹」，放入标准 GPX 1.1（WGS-84 自动转火星坐标 GCJ-02）或本工具 JSON 后点「刷新列表」（建议 1 秒采样且单步 <= 7 m）。

【开源与致谢】
- 项目仓库：https://github.com/Fishquito7/SHNU-campus-run
- 底层 WMPF 运行时宿主与扫码授权框架裁切自 Huo (@yiyihuohuo) 开源的 WMPFWorkbench-go (https://github.com/yiyihuohuo/WMPFWorkbench-go, Apache-2.0) 与 wx-dump (https://github.com/yiyihuohuo/wx-dump, MIT)，详见同目录 WMPF_LICENSE.txt、NOTICE 与 THIRD_PARTY_NOTICES.md。
'@ | Set-Content -Path (Join-Path $StageDir '使用说明.txt') -Encoding UTF8

Write-Output '4/5 Privacy & integrity audit on dist\SHNU-CampusRun\...'
$forbidden = Get-ChildItem -Recurse -Force $StageDir | Where-Object {
  $_.Name -in @('data', 'out', '.git', 'account.json', 'config.json', 'network.db', 'wxapkg-offline.exe', 'yyb-login-service.exe') -or
  $_.Extension -in @('.wxapkg', '.zip')
}
if ($forbidden) {
  $forbidden | Select-Object FullName | Format-Table -AutoSize
  throw 'PRIVACY/INTEGRITY AUDIT FAILED: found forbidden personal/unused files in dist!'
}
if (-not (Test-Path (Join-Path $StageDir 'runtime\5.10.7300.414\runtime\flue.dll'))) {
  throw 'INTEGRITY AUDIT FAILED: flue.dll missing!'
}
$routeFiles = Get-ChildItem (Join-Path $StageDir 'routes') -File
if ($routeFiles.Count -ne 1 -or $routeFiles[0].Name -ne 'shnu_fengxian_2km_gcj02.json') {
  throw "INTEGRITY AUDIT FAILED: expected only shnu_fengxian_2km_gcj02.json in routes/, got $($routeFiles.Name -join ', ')"
}
Write-Output 'Privacy & integrity audit PASSED (0 personal files, 0 unused helpers, 1 default route JSON, complete WMPF runtime).'

Write-Output "5/5 Compressing dist\$ZipName..."
if (Test-Path $ZipPath) { Remove-Item -Force $ZipPath }
Push-Location $DistRoot
try {
  tar.exe -a -c -f $ZipPath 'SHNU-CampusRun'
  if ($LASTEXITCODE -ne 0) { throw "tar.exe zip failed ($LASTEXITCODE)" }
} finally {
  Pop-Location
}

$exeSizeMB = [math]::Round(((Get-Item (Join-Path $StageDir 'SHNU-CampusRun.exe')).Length / 1MB), 2)
$zipItem = Get-Item $ZipPath
$hash = (Get-FileHash -Algorithm SHA256 $ZipPath).Hash
$dirSizeMB = [math]::Round(((Get-ChildItem -Recurse -File $StageDir | Measure-Object -Property Length -Sum).Sum / 1MB), 2)
$zipSizeMB = [math]::Round(($zipItem.Length / 1MB), 2)
Write-Output 'Summary:'
Write-Output ("  Exe:    $exeSizeMB MB (single exe + 3 embedded helpers)")
Write-Output ("  Folder: $StageDir ($dirSizeMB MB)")
Write-Output ("  Zip:    $ZipPath ($zipSizeMB MB)")
Write-Output ("  SHA256: $hash")

# Ask Windows Shell to refresh cached exe icons so Explorer reflects updated rsrc.syso.
try {
  Add-Type -Namespace Win32 -Name ShellNotify -MemberDefinition '[DllImport("shell32.dll")] public static extern void SHChangeNotify(int wEventId, uint uFlags, IntPtr dwItem1, IntPtr dwItem2);' -ErrorAction SilentlyContinue
  [Win32.ShellNotify]::SHChangeNotify(0x08000000, 0, [IntPtr]::Zero, [IntPtr]::Zero)
  $ie4 = Join-Path $env:SystemRoot 'System32\ie4uinit.exe'
  if (Test-Path $ie4) { Start-Process -FilePath $ie4 -ArgumentList '-show' -WindowStyle Hidden -ErrorAction SilentlyContinue }
} catch {}
