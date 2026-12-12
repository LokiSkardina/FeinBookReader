# From the project root run .\portable\build.ps1 with x64 Node.js 22+ on PATH.
# The build uses the Windows .NET Framework compiler and a local WebView2 SDK cache.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
Add-Type -AssemblyName System.IO.Compression.FileSystem

$root = Split-Path -Parent $PSScriptRoot
$work = Join-Path $root '.build'
$tools = Join-Path $work 'tools'
$dist = Join-Path $root 'dist'
$compiler = Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$license = Join-Path (Split-Path -Parent $node) 'LICENSE'
if (!(Test-Path -LiteralPath $license -PathType Leaf)) { throw "Missing Node.js license beside $node" }
if (!(Test-Path -LiteralPath $compiler -PathType Leaf)) { throw 'The Windows .NET Framework compiler is required.' }
$version = '1.0.4370.26'
$hash = '1C0DACAC84B70109B3FD42F90C53A0BA942ABC3A87590D7A4E0CCD86E4A06CF4'
$sdk = Join-Path $tools "Microsoft.Web.WebView2.$version.nupkg"
foreach ($path in @($work, $tools, $dist)) {
    $directory = New-Item -ItemType Directory -Path $path -Force
    if ($directory.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unexpected directory link at $path" }
}
if (!(Test-Path -LiteralPath $sdk -PathType Leaf)) {
    $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$version/microsoft.web.webview2.$version.nupkg"
    Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $sdk
}
if ((Get-FileHash -LiteralPath $sdk -Algorithm SHA256).Hash -ne $hash) { throw 'Unexpected WebView2 SDK checksum.' }

$staging = Join-Path $work ('stage-' + [Guid]::NewGuid().ToString('N'))
$release = Join-Path $staging 'Fein Book Reader'
$app = Join-Path $release 'app'
$temp = Join-Path $staging 'temp'
$archive = Join-Path $staging 'Fein-Book-Reader-Windows-x64.zip'
$output = Join-Path $dist (Split-Path -Leaf $archive)
$previousTemp = $env:TEMP
$previousTmp = $env:TMP
try {
    foreach ($subdir in @('app\licenses', 'app\public', 'screenshots', 'books', 'data')) {
        New-Item -ItemType Directory -Path (Join-Path $release $subdir) -Force | Out-Null
    }
    New-Item -ItemType Directory -Path $temp | Out-Null
    $env:TEMP = $temp
    $env:TMP = $temp
    & $node -e "if (process.arch !== 'x64' || Number(process.versions.node.split('.')[0]) < 22) process.exit(1)"
    if ($LASTEXITCODE -ne 0) { throw 'Use an x64 build of Node.js 22 or later.' }

    # Only ship the application and its documentation. Never copy a working library or a browser profile.
    Copy-Item -LiteralPath $node -Destination (Join-Path $app 'node.exe')
    Copy-Item -LiteralPath $license -Destination (Join-Path $app 'licenses\Node-LICENSE.txt')
    Copy-Item -LiteralPath (Join-Path $root 'README.md') -Destination $release
    foreach ($name in @('1.jpg', '2.png', '3.png')) {
        Copy-Item -LiteralPath (Join-Path $root "screenshots\$name") -Destination (Join-Path $release 'screenshots')
    }
    foreach ($name in @('server.mjs', 'book-folder.mjs')) {
        Copy-Item -LiteralPath (Join-Path $root $name) -Destination $app
    }
    $assets = @('app.js', 'book-content.js', 'book-formats.js', 'epub.js', 'index.html', 'pages.js',
                'styles.css', 'zip.mjs', 'feinreader.ico', 'feinreader.png')
    foreach ($name in $assets) {
        Copy-Item -LiteralPath (Join-Path $root "public\$name") -Destination (Join-Path $app 'public')
    }

    $files = @{
        'lib/net462/Microsoft.Web.WebView2.Core.dll' = 'Microsoft.Web.WebView2.Core.dll'
        'lib/net462/Microsoft.Web.WebView2.WinForms.dll' = 'Microsoft.Web.WebView2.WinForms.dll'
        'runtimes/win-x64/native/WebView2Loader.dll' = 'WebView2Loader.dll'
        'LICENSE.txt' = 'licenses\WebView2-LICENSE.txt'
        'NOTICE.txt' = 'licenses\WebView2-NOTICE.txt'
    }
    $package = [IO.Compression.ZipFile]::OpenRead($sdk)
    try {
        foreach ($entry in $files.GetEnumerator()) {
            [IO.Compression.ZipFileExtensions]::ExtractToFile($package.GetEntry($entry.Key), (Join-Path $app $entry.Value))
        }
    } finally { $package.Dispose() }

    $arguments = @('/nologo', '/target:winexe', '/platform:x64', '/optimize+', '/debug-', '/utf8output',
        '/reference:System.Windows.Forms.dll', '/reference:System.Drawing.dll',
        "/reference:$app\Microsoft.Web.WebView2.Core.dll", "/reference:$app\Microsoft.Web.WebView2.WinForms.dll",
        "/win32icon:$app\public\feinreader.ico", "/win32manifest:$PSScriptRoot\reader.manifest",
        "/out:$release\Fein Book Reader.exe", "$PSScriptRoot\Launcher.cs")
    & $compiler @arguments
    if ($LASTEXITCODE -ne 0) { throw 'The launcher build failed.' }

    [IO.Compression.ZipFile]::CreateFromDirectory($release, $archive, [IO.Compression.CompressionLevel]::Optimal, $true)
    if (Test-Path -LiteralPath $output) {
        [IO.File]::Replace($archive, $output, (Join-Path $staging 'previous.zip'))
    } else {
        [IO.File]::Move($archive, $output)
    }
    Get-Item -LiteralPath $output | Select-Object FullName, Length
} finally {
    $env:TEMP = $previousTemp
    $env:TMP = $previousTmp
    if (Test-Path -LiteralPath $staging) {
        $resolved = (Resolve-Path -LiteralPath $staging).ProviderPath
        if ((Split-Path -Parent $resolved) -ne $work -or (Split-Path -Leaf $resolved) -notmatch '^stage-[0-9a-f]{32}$' -or
            (Get-Item -LiteralPath $resolved).Attributes -band [IO.FileAttributes]::ReparsePoint -or
            (Get-ChildItem -LiteralPath $resolved -Recurse -Force -Attributes ReparsePoint)) {
            throw 'Unexpected staging path, leaving it untouched.'
        }
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
