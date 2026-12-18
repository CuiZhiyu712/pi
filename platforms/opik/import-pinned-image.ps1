# Imports one locked linux/amd64 image to a verified local alias when registry pulls fail.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string]$ImageName,
    [Parameter(Mandatory)]
    [string]$LockPath,
    [Parameter(Mandatory)]
    [string]$DockerConfigDirectory,
    [Parameter(Mandatory)]
    [string]$DockerEndpoint,
    [Parameter(Mandatory)]
    [string]$TempDirectory
)

$ErrorActionPreference = 'Stop'
$lock = Get-Content -LiteralPath $LockPath -Raw | ConvertFrom-Json
if ($lock.schemaVersion -ne 2) { throw 'Unsupported upstream.lock.json schema version.' }
$entries = @($lock.images | Where-Object { $_.name -ceq $ImageName })
if ($entries.Count -ne 1) { throw "Image '$ImageName' is not an entry in upstream.lock.json." }
$image = $entries[0]
if ($image.indexDigest -notmatch '^sha256:[0-9a-f]{64}$' -or $image.linuxAmd64Digest -notmatch '^sha256:[0-9a-f]{64}$') {
    throw "Image '$ImageName' has an invalid locked digest."
}

$services = @($image.services)
if ($services.Count -eq 0) { throw "Image '$ImageName' is not used by a D1 Compose service." }

$repository = [regex]::Replace($ImageName, ':[^/:@]+$', '')
if ($repository -ceq $ImageName) { throw "Image '$ImageName' has no fixed tag in the lock." }
$digestSuffix = $image.linuxAmd64Digest.Substring(7, 12)
$slug = ($repository.Split('/')[-1] -replace '[^a-z0-9_.-]', '-').ToLowerInvariant()
$localAlias = "personal-agent-opik/${slug}:$($lock.release)-amd64-$digestSuffix"
$sourceReference = "$repository@$($image.linuxAmd64Digest)"
$dockerPrefix = @('--config', $DockerConfigDirectory, '--host', $DockerEndpoint)

function Get-DockerImageInfo {
    param([string]$Reference)

    $inspectArgs = @('image', 'inspect', $Reference)
    $raw = & docker @dockerPrefix @inspectArgs 2>$null
    if ($LASTEXITCODE -ne 0) { return $null }
    $records = @($raw | ConvertFrom-Json)
    if ($records.Count -ne 1) { throw "Expected one Docker image record for '$Reference'." }
    return $records[0]
}

function Get-DockerImageIds {
    param([string]$Reference)

    $listArgs = @('image', 'ls', '--quiet', '--filter', "reference=$Reference")
    $raw = & docker @dockerPrefix @listArgs
    if ($LASTEXITCODE -ne 0) { throw "Could not list local image '$Reference'." }
    return @($raw | ForEach-Object { $_.Trim() } | Where-Object { $_ -ne '' } | Sort-Object -Unique)
}

function Assert-LockedImageDescriptor {
    param([object]$ImageInfo)

    if ($ImageInfo.Descriptor.digest -cne $image.linuxAmd64Digest) {
        throw "Local image descriptor '$($ImageInfo.Descriptor.digest)' does not match '$($image.linuxAmd64Digest)'."
    }
    if ("$($ImageInfo.Os)/$($ImageInfo.Architecture)" -cne 'linux/amd64') {
        throw "Imported image platform '$($ImageInfo.Os)/$($ImageInfo.Architecture)' is not linux/amd64."
    }
}

function Add-VerifiedLocalTag {
    param([string]$ImageId)

    $byId = Get-DockerImageInfo $ImageId
    if ($null -eq $byId) { throw "Imported image '$ImageId' cannot be inspected by ID." }
    Assert-LockedImageDescriptor $byId

    $tagArgs = @('image', 'tag', $ImageId, $localAlias)
    & docker @dockerPrefix @tagArgs
    if ($LASTEXITCODE -ne 0) { throw "Could not tag verified image '$ImageId' as '$localAlias'." }

    $byAlias = Get-DockerImageInfo $localAlias
    if ($null -eq $byAlias) { throw "Verified alias '$localAlias' is not addressable in the local image store." }
    Assert-LockedImageDescriptor $byAlias
}

$existingIds = Get-DockerImageIds $localAlias
if ($existingIds.Count -gt 1) { throw "Local alias '$localAlias' resolves to multiple images." }
if ($existingIds.Count -eq 1) {
    Add-VerifiedLocalTag $existingIds[0]
    return [pscustomobject]@{
        name = $ImageName
        indexDigest = $image.indexDigest
        linuxAmd64Digest = $image.linuxAmd64Digest
        alias = $localAlias
        services = $services
        imported = $false
    }
}

$tool = $lock.imageImportTool
if ($tool.version -cne '0.22.1' -or $tool.license -cne 'Apache-2.0') {
    throw 'The locked crane fallback tool metadata is not the reviewed release.'
}
$archivePath = Join-Path $TempDirectory 'go-containerregistry_Windows_x86_64.tar.gz'
if (-not (Test-Path -LiteralPath $archivePath -PathType Leaf)) {
    $curlArgs = @('-fSsL', '--output', $archivePath, $tool.archiveUrl)
    & curl.exe @curlArgs
    if ($LASTEXITCODE -ne 0) { throw "Could not download the pinned crane archive from $($tool.archiveUrl)." }
}
$archiveSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $archivePath).Hash.ToLowerInvariant()
if ($archiveSha256 -cne $tool.archiveSha256) { throw "Pinned crane archive checksum mismatch: $archiveSha256" }

$craneDirectory = Join-Path $TempDirectory "crane-$($tool.version)"
if (-not (Test-Path -LiteralPath $craneDirectory -PathType Container)) {
    New-Item -ItemType Directory -Path $craneDirectory | Out-Null
}
$cranePath = Join-Path $craneDirectory 'crane.exe'
if (-not (Test-Path -LiteralPath $cranePath -PathType Leaf)) {
    $extractArgs = @('-xf', $archivePath, '-C', $craneDirectory, 'crane.exe')
    & tar.exe @extractArgs
    if ($LASTEXITCODE -ne 0) { throw 'Could not extract crane.exe from the verified archive.' }
}
$versionArgs = @('version')
$craneVersion = & $cranePath @versionArgs
if ($LASTEXITCODE -ne 0 -or $craneVersion -cne $tool.version) { throw "Expected crane $($tool.version), found '$craneVersion'." }

$ociDirectory = Join-Path $TempDirectory "oci-$slug-$digestSuffix"
if (Test-Path -LiteralPath $ociDirectory) { throw "Temporary OCI destination already exists: $ociDirectory" }
$previousDockerConfig = $env:DOCKER_CONFIG
try {
    $env:DOCKER_CONFIG = $DockerConfigDirectory
    $craneArgs = @('pull', '--format=oci', '--annotate-ref', '--platform=linux/amd64', $sourceReference, $ociDirectory)
    & $cranePath @craneArgs | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "crane could not pull locked image '$sourceReference'." }
} finally {
    if ($null -eq $previousDockerConfig) {
        Remove-Item Env:\DOCKER_CONFIG -ErrorAction SilentlyContinue
    } else {
        $env:DOCKER_CONFIG = $previousDockerConfig
    }
}

$layoutIndexPath = Join-Path $ociDirectory 'index.json'
$layoutIndex = Get-Content -LiteralPath $layoutIndexPath -Raw | ConvertFrom-Json
$matchingDescriptors = @($layoutIndex.manifests | Where-Object { $_.digest -ceq $image.linuxAmd64Digest })
if ($matchingDescriptors.Count -ne 1) { throw "OCI layout does not contain exactly one locked manifest for '$ImageName'." }
$descriptor = $matchingDescriptors[0]
$refName = $descriptor.annotations.PSObject.Properties['org.opencontainers.image.ref.name']
if ($null -eq $refName) { throw 'OCI layout is missing the ref.name annotation needed by docker load.' }
$refName.Value = $localAlias

$manifestHex = $image.linuxAmd64Digest.Substring(7)
$manifestPath = Join-Path (Join-Path $ociDirectory 'blobs/sha256') $manifestHex
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) { throw "OCI manifest blob is missing: $manifestPath" }
$manifestSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $manifestPath).Hash.ToLowerInvariant()
if ("sha256:$manifestSha256" -cne $image.linuxAmd64Digest) { throw 'OCI manifest bytes do not match the locked linux/amd64 digest.' }
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$blobDescriptors = @($manifest.config) + @($manifest.layers)
foreach ($blob in $blobDescriptors) {
    if ($blob.digest -notmatch '^sha256:[0-9a-f]{64}$') { throw "Image '$ImageName' has an invalid blob digest." }
    $blobPath = Join-Path (Join-Path $ociDirectory 'blobs/sha256') $blob.digest.Substring(7)
    if (-not (Test-Path -LiteralPath $blobPath -PathType Leaf)) { throw "OCI image blob is missing: $($blob.digest)" }
    $blobSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $blobPath).Hash.ToLowerInvariant()
    if ("sha256:$blobSha256" -cne $blob.digest) { throw "OCI image blob does not match its descriptor: $($blob.digest)" }
}
$configPath = Join-Path (Join-Path $ociDirectory 'blobs/sha256') $manifest.config.digest.Substring(7)
$imageConfig = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
if ("$($imageConfig.os)/$($imageConfig.architecture)" -cne 'linux/amd64') {
    throw "Locked image config platform '$($imageConfig.os)/$($imageConfig.architecture)' is not linux/amd64."
}
[System.IO.File]::WriteAllText($layoutIndexPath, ($layoutIndex | ConvertTo-Json -Depth 40), [System.Text.UTF8Encoding]::new($false))

$archivePathForLoad = Join-Path $TempDirectory "image-$slug-$digestSuffix.tar"
$tarArgs = @('-cf', $archivePathForLoad, '-C', $ociDirectory, '.')
& tar.exe @tarArgs
if ($LASTEXITCODE -ne 0) { throw 'Could not create the OCI archive for docker load.' }
$loadArgs = @('load', '--input', $archivePathForLoad)
& docker @dockerPrefix @loadArgs | Out-Host
if ($LASTEXITCODE -ne 0) { throw "Docker could not load verified OCI image '$sourceReference'." }

$importedIds = Get-DockerImageIds $localAlias
if ($importedIds.Count -ne 1) { throw "docker load did not produce one local image for '$localAlias'." }
Add-VerifiedLocalTag $importedIds[0]

[pscustomobject]@{
    name = $ImageName
    indexDigest = $image.indexDigest
    linuxAmd64Digest = $image.linuxAmd64Digest
    alias = $localAlias
    services = $services
    imported = $true
}
