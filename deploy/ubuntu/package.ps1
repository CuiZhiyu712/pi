$ErrorActionPreference = 'Stop'
Push-Location (Join-Path $PSScriptRoot '../..')
try {
    if (!(Test-Path packages/personal-web/dist/server.js)) { throw 'Build personal-web first.' }
    $manifest = Get-Content -Raw package-lock.json | ConvertFrom-Json -AsHashtable
    $files = @('package.json','package-lock.json','LICENSE')
    foreach ($path in $manifest.packages.Keys) {
        if (!$path -or $path.Contains('node_modules')) { continue }
        $files += "$path/package.json"
        if ($path -match '^packages/[^/]+$' -and (Test-Path "$path/dist")) { $files += "$path/dist" }
    }
    $bundle = Join-Path $PSScriptRoot 'personal-agent.tgz'
    tar.exe -czf $bundle --exclude '*.map' --exclude '*.d.ts' @files -C deploy/ubuntu Dockerfile install.sh
    if ($LASTEXITCODE) { throw 'Packaging failed.' }
    Get-Item $bundle | Select-Object FullName, Length
} finally {
    Pop-Location
}
