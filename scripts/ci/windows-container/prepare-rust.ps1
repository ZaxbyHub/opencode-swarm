# Only stage toolchain inputs; no source build or test runs on the host.
param(
    [Parameter(Mandatory)][string]$Source,
    [Parameter(Mandatory)][string]$Context
)
$ErrorActionPreference = 'Stop'
if (Test-Path -LiteralPath $Context) { throw 'Build context must not exist' }
$rust = '1.100.1-x86_64-pc-windows-msvc'
$msvcVersion = '14.44.35207'
$sdkVersion = '10.0.26100.0'
$programFilesX86 = ${env:ProgramFiles(x86)}
$vswhere = Join-Path $programFilesX86 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = @(& $vswhere -products Microsoft.VisualStudio.Product.Enterprise -version '[17.14,17.15)' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath)
if ($LASTEXITCODE -ne 0 -or $vs.Count -ne 1) { throw 'Expected one pinned Visual Studio 17.14 instance' }
$vc = Join-Path $vs[0] "VC/Tools/MSVC/$msvcVersion"
$sdk = Join-Path $programFilesX86 "Windows Kits/10/Lib/$sdkVersion"
$lockfile = Join-Path $Source 'runners/swarm-sandbox-runner/Cargo.lock'
if (!(Test-Path $lockfile -PathType Leaf)) { throw 'Locked Rust dependency manifest is required' }
& rustup toolchain install $rust --profile minimal
if ($LASTEXITCODE -ne 0) { throw 'Pinned Rust setup failed' }
$rustc = & rustup which --toolchain $rust rustc
if ($LASTEXITCODE -ne 0 -or !(Test-Path $rustc -PathType Leaf)) { throw 'Pinned Rust toolchain missing' }
$rustRoot = Split-Path -Parent (Split-Path -Parent $rustc)
function Copy-Inputs([string]$From, [string]$To) {
    if (!(Test-Path -LiteralPath $From -PathType Container)) { throw "Required pinned input unavailable: $From" }
    & robocopy.exe $From $To /E /COPY:DAT /DCOPY:DAT /R:1 /W:1 /XJ /SL /NJH /NJS /NFL /NDL /NP
    if ($LASTEXITCODE -ge 8) { throw "Staging failed for $From (robocopy $LASTEXITCODE)" }
}
Copy-Inputs (Join-Path $rustRoot 'bin') (Join-Path $Context 'tools/rust/bin')
Copy-Inputs (Join-Path $rustRoot 'lib') (Join-Path $Context 'tools/rust/lib')
Copy-Inputs (Join-Path $vc 'bin/Hostx64/x64') (Join-Path $Context 'tools/msvc-bin')
Copy-Inputs (Join-Path $vc 'lib/x64') (Join-Path $Context 'tools/msvc-lib')
Copy-Inputs (Join-Path $sdk 'um/x64') (Join-Path $Context 'tools/sdk-um')
Copy-Inputs (Join-Path $sdk 'ucrt/x64') (Join-Path $Context 'tools/sdk-ucrt')
Copy-Inputs (Join-Path $Source 'runners/swarm-sandbox-runner') (Join-Path $Context 'source')
Copy-Item -LiteralPath (Join-Path $Source 'scripts/ci/windows-container/Dockerfile.rust') -Destination (Join-Path $Context 'Dockerfile')
foreach ($path in @('tools/rust/bin/rustc.exe','tools/msvc-bin/link.exe','tools/sdk-um/kernel32.lib','tools/sdk-ucrt/ucrt.lib','source/Cargo.lock')) {
    $digest = Get-FileHash -LiteralPath (Join-Path $Context $path) -Algorithm SHA256
    Write-Host "$path sha256=$($digest.Hash.ToLowerInvariant())"
}
Write-Host "MSVC=$msvcVersion SDK=$sdkVersion Rust=$rust"
exit 0
