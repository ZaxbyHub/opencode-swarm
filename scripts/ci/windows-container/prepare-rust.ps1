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
# Toolchain inputs come from the runner image and rustup, so they are
# externally mutable: compare each staged sentinel to its pinned SHA256 and
# fail on drift, like prepare-bun.ps1's Get-PinnedFile. Bump a pin only
# together with the matching version constant above. Cargo.lock is checked-in
# source (already pinned by the commit and by `cargo build --locked`), so its
# digest is printed, not pinned.
$pinned = [ordered]@{
    'tools/rust/bin/rustc.exe' = 'f541bdcfb8aa8d620aaefd9d61ef2766261e8aac163f63e210935093d72f92d2'
    'tools/msvc-bin/link.exe' = '49a5df25c3182a22684375b1d62a025016deffccea247894fe5ca2c85610c6a6'
    'tools/sdk-um/kernel32.lib' = '842f5ce7ad8cf5aab7491b791e7968d2be510ae93f4019d3311797289399d221'
    'tools/sdk-ucrt/ucrt.lib' = '7ef4eac926bf597d2f243f16cdfed7e0db22cb3ca34a1d7e088a84c994a03d66'
}
foreach ($path in $pinned.Keys) {
    $actual = (Get-FileHash -LiteralPath (Join-Path $Context $path) -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -cne $pinned[$path]) { throw "Unexpected SHA256 for $path (observed $actual)" }
    Write-Host "$path sha256=$actual"
}
$lockDigest = (Get-FileHash -LiteralPath (Join-Path $Context 'source/Cargo.lock') -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host "source/Cargo.lock sha256=$lockDigest"
Write-Host "MSVC=$msvcVersion SDK=$sdkVersion Rust=$rust"
exit 0
