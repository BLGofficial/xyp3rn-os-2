# Compiles launcher/XYP3RN-OS.cs into "XYP3RN OS.exe" at the repo root using the
# C# compiler that ships with Windows (.NET Framework 4.x) — no SDK needed.
$ErrorActionPreference = "Stop"
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
$out = Join-Path (Split-Path -Parent $PSScriptRoot) "XYP3RN OS.exe"
& $csc /nologo /target:winexe /optimize "/win32icon:$PSScriptRoot\xyp3rn.ico" "/out:$out" /r:System.Windows.Forms.dll "$PSScriptRoot\XYP3RN-OS.cs"
if ($LASTEXITCODE -ne 0) { throw "csc failed ($LASTEXITCODE)" }
Write-Host "Built $out"
