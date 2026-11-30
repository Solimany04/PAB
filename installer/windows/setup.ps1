# PAB setup for Windows (called by Setup.cmd and Uninstall.cmd).
# Makes sure a Node.js 20+ runtime is available, then hands over to installer/setup.mjs.
# If Node.js is missing, a private copy is downloaded from nodejs.org into the install folder
# (no administrator rights, nothing added to PATH), checked against its published SHA-256.

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$installDir = if ($env:PAB_INSTALL_DIR) { $env:PAB_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA 'PAB' }
$runtimeDir = Join-Path $installDir 'runtime'
$uninstalling = $args -contains '--uninstall'

function Get-NodeMajor([string]$exe) {
    try {
        $v = & $exe --version 2>$null
        if ($v -match '^v(\d+)\.') { return [int]$Matches[1] }
    } catch { }
    return 0
}

function Install-PortableNode {
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64') { 'arm64' } else { 'x64' }
    Write-Host "Node.js 20+ was not found. Downloading a private copy from nodejs.org (about 30 MB)..."
    $index = Invoke-RestMethod -UseBasicParsing 'https://nodejs.org/dist/index.json'
    $release = $index | Where-Object { $_.lts -and ($_.files -contains "win-$arch-zip") } | Select-Object -First 1
    if (-not $release) { throw "Could not find a Node.js LTS build for win-$arch." }
    $version = $release.version
    $name = "node-$version-win-$arch"
    $base = "https://nodejs.org/dist/$version"
    $tmp = Join-Path ([IO.Path]::GetTempPath()) ("pab-node-" + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tmp | Out-Null
    try {
        $zip = Join-Path $tmp "$name.zip"
        Invoke-WebRequest -UseBasicParsing "$base/$name.zip" -OutFile $zip
        $sums = (Invoke-WebRequest -UseBasicParsing "$base/SHASUMS256.txt").Content
        $expected = ($sums -split "`n" | Where-Object { $_ -match "\s$name\.zip$" }) -replace '\s.*$', ''
        $actual = (Get-FileHash -Algorithm SHA256 $zip).Hash
        if (-not $expected -or $actual -ne $expected.Trim().ToUpper()) { throw "Checksum mismatch for $name.zip. The download was not used." }
        Expand-Archive -Path $zip -DestinationPath $tmp -Force
        if (Test-Path $runtimeDir) { Remove-Item -Recurse -Force $runtimeDir }
        New-Item -ItemType Directory -Path $installDir -Force | Out-Null
        Move-Item (Join-Path $tmp $name) $runtimeDir
    } finally {
        Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue
    }
    Write-Host "Node.js $version installed to $runtimeDir"
}

try {
    # Files extracted from a downloaded zip carry the "from the internet" mark; clear it for our own files.
    Get-ChildItem -Path $repoRoot -Recurse -File -ErrorAction SilentlyContinue | Unblock-File -ErrorAction SilentlyContinue

    $node = $null
    $systemNode = Get-Command node.exe -ErrorAction SilentlyContinue
    $forcePortable = [bool]$env:PAB_FORCE_PORTABLE_NODE  # used by CI to test the download path
    if (-not $forcePortable -and $systemNode -and (Get-NodeMajor $systemNode.Source) -ge 20) {
        $node = $systemNode.Source
    } elseif ((Test-Path (Join-Path $runtimeDir 'node.exe')) -and (Get-NodeMajor (Join-Path $runtimeDir 'node.exe')) -ge 20) {
        $node = Join-Path $runtimeDir 'node.exe'
    } elseif ($uninstalling) {
        $node = $null
    } else {
        Install-PortableNode
        $node = Join-Path $runtimeDir 'node.exe'
    }

    if ($node) {
        & $node (Join-Path $repoRoot 'installer\setup.mjs') @args
        $code = $LASTEXITCODE
    } else {
        $code = 0
    }

    if ($uninstalling -and (Test-Path $installDir) -and ($installDir -ne $repoRoot)) {
        Remove-Item -Recurse -Force $installDir -ErrorAction SilentlyContinue
        if (-not (Test-Path $installDir)) { Write-Host "Removed $installDir" }
    }
    exit $code
} catch {
    Write-Host ""
    Write-Host "Setup failed: $($_.Exception.Message)" -ForegroundColor Red
    exit 1
}
