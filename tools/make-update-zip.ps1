# 打「免安装更新包」：把源码（package.json + electron + renderer + build 图标）
# 压成 W-IUI-app-<版本>.zip，解压后正好覆盖安装目录里的 resources\app。
# 用法：pwsh -NoProfile -File tools\make-update-zip.ps1 [-OutDir <目录>]

param(
  [string]$OutDir = ""
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)   # app-desktop
if (-not $OutDir) { $OutDir = Join-Path $root 'dist-release' }

$pkg = Get-Content -LiteralPath (Join-Path $root 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$ver = $pkg.version
if (-not $ver) { throw 'package.json 里没有 version' }

$stage = Join-Path ([System.IO.Path]::GetTempPath()) ('w-iui-stage-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage -Force | Out-Null

foreach ($item in @('package.json', 'electron', 'renderer')) {
  $src = Join-Path $root $item
  if (-not (Test-Path -LiteralPath $src)) { throw "缺少必需内容：$item" }
  Copy-Item -LiteralPath $src -Destination $stage -Recurse -Force
}
$icon = Join-Path $root 'build\icon.png'
if (Test-Path -LiteralPath $icon) {
  New-Item -ItemType Directory -Path (Join-Path $stage 'build') -Force | Out-Null
  Copy-Item -LiteralPath $icon -Destination (Join-Path $stage 'build\icon.png') -Force
}

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$zip = Join-Path $OutDir ("W-IUI-app-{0}.zip" -f $ver)
if (Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip -Force }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal
Remove-Item -LiteralPath $stage -Recurse -Force

$hash = (Get-FileHash -LiteralPath $zip -Algorithm SHA256).Hash
$size = [math]::Round((Get-Item -LiteralPath $zip).Length / 1KB, 1)
Write-Output ("更新包：{0}" -f $zip)
Write-Output ("版本：{0}  体积：{1} KB  SHA256：{2}" -f $ver, $size, $hash)
