# Exposes the runner's Visual Studio C++ toolchain to node-gyp as a VS Developer Prompt would
# (VCINSTALLDIR, VSCMD_VER, WindowsSDKVersion). node-gyp then uses that installation directly
# instead of its PowerShell query of every Visual Studio instance, which overflows its output
# buffer on the windows-latest image (ERR_CHILD_PROCESS_STDIO_MAXBUFFER, ADR 0022).
$ErrorActionPreference = 'Stop'

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (-not (Test-Path $vswhere)) { throw "vswhere not found at $vswhere" }

$vs = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -format json | ConvertFrom-Json
if (-not $vs) { throw 'No Visual Studio with the C++ x64 tools' }
$vs = @($vs)[0]

$include = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\Include'
$sdk = Get-ChildItem $include -Directory |
  Where-Object { $_.Name -match '^10\.0\.\d+\.\d+$' -and (Test-Path (Join-Path $_.FullName 'um\windows.h')) } |
  Sort-Object { [version]$_.Name } -Descending |
  Select-Object -First 1
if (-not $sdk) { throw "No Windows 10 SDK under $include" }

$vc = Join-Path $vs.installationPath 'VC\'
"VCINSTALLDIR=$vc" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append
"VSCMD_VER=$($vs.installationVersion)" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append
"WindowsSDKVersion=$($sdk.Name)\" | Out-File -FilePath $env:GITHUB_ENV -Encoding utf8 -Append
Write-Host "Visual Studio $($vs.installationVersion) at $($vs.installationPath), Windows SDK $($sdk.Name)"
