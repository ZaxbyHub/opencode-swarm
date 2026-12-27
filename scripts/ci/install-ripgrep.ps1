# Both Windows unit lanes use just rg.exe, never a package install or a shim.
param([Parameter(Mandatory)][string]$Destination)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$name = 'ripgrep-15.2.0-x86_64-pc-windows-msvc'
$downloads = $env:RUNNER_TEMP
$zipName = "$(New-Guid).zip"
$zip = Join-Path $downloads $zipName
. (Join-Path $PSScriptRoot 'Get-PinnedFile.ps1')
New-Item -ItemType Directory -Path $Destination | Out-Null
try {
    Get-PinnedFile "https://github.com/BurntSushi/ripgrep/releases/download/15.2.0/$name.zip" $zipName '71b2fef860abe467217a538ff31de02f5258807c0129f771846f87bd029aafc5' | Out-Null
    $archive = [IO.Compression.ZipFile]::OpenRead($zip)
    try {
        $exe = Join-Path $Destination 'rg.exe'
        [IO.Compression.ZipFileExtensions]::ExtractToFile($archive.GetEntry("$name/rg.exe"), $exe)
        if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne '14231169855ec5205cf5a1b6f1db358ff4aed4247c86b69ce8aae647c77f6680') {
            throw 'Unexpected rg.exe SHA256'
        }
    } finally { $archive.Dispose() }
} finally { [IO.File]::Delete($zip) }
