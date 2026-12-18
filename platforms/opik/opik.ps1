# Starts, stops, or inspects only the personal-agent-opik Compose project.
[CmdletBinding()]
param(
    [ValidateSet('start', 'start-local', 'stop', 'status', 'config', 'images')]
    [string]$Action = 'status'
)

$ErrorActionPreference = 'Stop'
$platformRoot = $PSScriptRoot
$composeDirectory = Join-Path $platformRoot 'upstream-compose'
$composeFiles = @(
    (Join-Path $composeDirectory 'docker-compose.yaml'),
    (Join-Path $platformRoot 'compose.personal.yaml')
)
$lockPath = Join-Path $platformRoot 'upstream.lock.json'
$helperPath = Join-Path $platformRoot 'import-pinned-image.ps1'
$summaryPath = Join-Path $platformRoot 'compose-summary.ps1'
$lock = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json
. $summaryPath
if ($lock.schemaVersion -ne 2) { throw 'Unsupported upstream.lock.json schema version.' }
$composeBaseArgs = @(
    'compose', '--project-name', 'personal-agent-opik',
    '--project-directory', $composeDirectory,
    '-f', $composeFiles[0],
    '-f', $composeFiles[1]
)

function Get-ExpectedLocalAlias {
    param([object]$Image, [object]$PinnedLock)

    $repository = [regex]::Replace($Image.name, ':[^/:@]+$', '')
    if ($repository -ceq $Image.name) { throw "Locked image '$($Image.name)' has no fixed tag." }
    $slug = ($repository.Split('/')[-1] -replace '[^a-z0-9_.-]', '-').ToLowerInvariant()
    $digestSuffix = $Image.linuxAmd64Digest.Substring(7, 12)
    return "personal-agent-opik/${slug}:$($PinnedLock.release)-amd64-$digestSuffix"
}

function Get-DockerImageInfo {
    param([string[]]$DockerPrefix, [string]$Reference)

    $inspectArgs = @('image', 'inspect', $Reference)
    $raw = & docker @DockerPrefix @inspectArgs 2>$null
    if ($LASTEXITCODE -ne 0) { return $null }
    $records = @($raw | ConvertFrom-Json)
    if ($records.Count -ne 1) { throw "Expected one local image record for '$Reference'." }
    return $records[0]
}

function Assert-LockedImageDescriptor {
    param([object]$ImageInfo, [object]$Image)

    if ($ImageInfo.Descriptor.digest -cne $Image.linuxAmd64Digest) {
        throw "Local image descriptor '$($ImageInfo.Descriptor.digest)' does not match the locked linux/amd64 manifest for '$($Image.name)'."
    }
    if ("$($ImageInfo.Os)/$($ImageInfo.Architecture)" -cne 'linux/amd64') {
        throw "Local image for '$($Image.name)' is not linux/amd64."
    }
}

function Get-MissingLockedImages {
    param([string[]]$DockerPrefix, [object]$PinnedLock)

    $missing = [System.Collections.Generic.List[object]]::new()
    foreach ($image in $PinnedLock.images) {
        $reference = "$($image.name)@$($image.indexDigest)"
        $record = Get-DockerImageInfo $DockerPrefix $reference
        if ($null -eq $record) {
            $missing.Add($image)
            continue
        }
        $lockedDigest = $image.indexDigest
        $matchingRepoDigests = @($record.RepoDigests | Where-Object { $_.EndsWith("@$lockedDigest", [System.StringComparison]::OrdinalIgnoreCase) })
        if ($matchingRepoDigests.Count -eq 0) { $missing.Add($image) }
    }
    return $missing.ToArray()
}

function Get-LocalImageOverrides {
    param([string[]]$DockerPrefix, [object]$PinnedLock)

    $overrides = [System.Collections.Generic.List[object]]::new()
    $missing = [System.Collections.Generic.List[object]]::new()
    foreach ($image in $PinnedLock.images) {
        $reference = "$($image.name)@$($image.indexDigest)"
        $remoteReference = Get-DockerImageInfo $DockerPrefix $reference
        if ($null -ne $remoteReference) {
            $matchingRepoDigests = @($remoteReference.RepoDigests | Where-Object { $_.EndsWith("@$($image.indexDigest)", [System.StringComparison]::OrdinalIgnoreCase) })
            if ($matchingRepoDigests.Count -gt 0) { continue }
        }

        $alias = Get-ExpectedLocalAlias $image $PinnedLock
        $aliasInfo = Get-DockerImageInfo $DockerPrefix $alias
        if ($null -eq $aliasInfo) {
            $missing.Add([pscustomobject]@{ image = $reference; reason = 'no matching RepoDigest or local alias' })
            continue
        }
        if ($aliasInfo.Descriptor.digest -cne $image.linuxAmd64Digest -or "$($aliasInfo.Os)/$($aliasInfo.Architecture)" -cne 'linux/amd64') {
            $missing.Add([pscustomobject]@{ image = $reference; reason = 'local alias descriptor/platform mismatch' })
            continue
        }
        $overrides.Add([pscustomobject]@{
            name = $image.name
            indexDigest = $image.indexDigest
            linuxAmd64Digest = $image.linuxAmd64Digest
            alias = $alias
            services = $image.services
        })
    }
    return [pscustomobject]@{ overrides = $overrides.ToArray(); missing = $missing.ToArray() }
}

function Write-ImageOverride {
    param([object[]]$Imports, [string]$Path)

    $lines = [System.Collections.Generic.List[string]]::new()
    $lines.Add('services:')
    foreach ($item in $Imports) {
        if ($item.alias -notmatch '^personal-agent-opik/[a-z0-9_.-]+:[a-z0-9_.-]+$') {
            throw "Invalid verified local image alias '$($item.alias)'."
        }
        foreach ($service in $item.services) {
            if ($service -notin @('backend', 'frontend', 'mysql', 'redis', 'clickhouse', 'zookeeper', 'minio', 'minio-init', 'mc', 'clickhouse-init')) {
                throw "Image fallback returned an unknown Compose service '$service'."
            }
            $lines.Add("  ${service}:")
            $lines.Add("    image: $($item.alias)")
            $lines.Add('    pull_policy: never')
        }
    }
    [System.IO.File]::WriteAllText($Path, (($lines -join "`n") + "`n"), [System.Text.UTF8Encoding]::new($false))
}

function Assert-ComposeConfig {
    param([object]$Config, [object[]]$Imports, [string[]]$DockerPrefix, [object]$PinnedLock)

    $frontendPorts = @()
    if ($null -ne $Config.services.frontend.ports) { $frontendPorts = @($Config.services.frontend.ports) }
    if ($frontendPorts.Count -ne 1 -or $frontendPorts[0].target -ne 5173 -or $frontendPorts[0].host_ip -cne '127.0.0.1' -or $frontendPorts[0].published -cne '5173') {
        throw 'The effective Opik frontend binding must remain 127.0.0.1:5173.'
    }
    foreach ($service in $Config.services.PSObject.Properties) {
        $servicePorts = $service.Value.ports
        if ($service.Name -cne 'frontend' -and $null -ne $servicePorts -and @($servicePorts).Count -gt 0) {
            throw "Unexpected published host port on Compose service '$($service.Name)'."
        }
    }
    $expectedVolumes = @('mysql', 'redis-data', 'clickhouse', 'clickhouse-server', 'clickhouse-config', 'zookeeper', 'minio-data')
    $volumeNames = @($Config.volumes.PSObject.Properties.Name)
    foreach ($volumeName in $expectedVolumes) {
        if ($volumeName -notin $volumeNames) { throw "Expected project volume '$volumeName' is missing." }
        $volumeDefinition = $Config.volumes.PSObject.Properties[$volumeName].Value
        if (-not $volumeDefinition.name.StartsWith('personal-agent-opik_', [System.StringComparison]::OrdinalIgnoreCase)) {
            throw "Volume '$volumeName' is not isolated under the personal-agent-opik project prefix."
        }
    }
    if ($volumeNames.Count -ne $expectedVolumes.Count) { throw 'The effective Compose file must contain exactly seven project data volumes.' }

    $lockedServiceNames = @($PinnedLock.images | ForEach-Object { $_.services })
    if (@($lockedServiceNames | Sort-Object -Unique).Count -ne $lockedServiceNames.Count) {
        throw 'The image lock maps a Compose service more than once.'
    }
    $serviceProperties = @($Config.services.PSObject.Properties)
    if ($serviceProperties.Count -ne $lockedServiceNames.Count) {
        throw 'The effective Compose service set does not match the pinned image service map.'
    }

    foreach ($service in $serviceProperties) {
        $matchingImages = @($PinnedLock.images | Where-Object { $_.services -ccontains $service.Name })
        if ($matchingImages.Count -ne 1) { throw "Compose service '$($service.Name)' has no unique locked image mapping." }
        $image = $matchingImages[0]
        $lockedReference = "$($image.name)@$($image.indexDigest)"
        if ($service.Value.image -ceq $lockedReference) { continue }

        $expectedAlias = Get-ExpectedLocalAlias $image $PinnedLock
        if ($service.Value.image -cne $expectedAlias -or $service.Value.pull_policy -cne 'never') {
            throw "Compose service '$($service.Name)' does not use its locked image reference or an exact verified local alias."
        }
        $matchingImports = @($Imports | Where-Object { $_.name -ceq $image.name })
        if ($matchingImports.Count -ne 1 -or
            $matchingImports[0].indexDigest -cne $image.indexDigest -or
            $matchingImports[0].linuxAmd64Digest -cne $image.linuxAmd64Digest -or
            $matchingImports[0].alias -cne $expectedAlias) {
            throw "Local alias for Compose service '$($service.Name)' has no matching lock record."
        }
        $aliasInfo = Get-DockerImageInfo $DockerPrefix $expectedAlias
        if ($null -eq $aliasInfo) { throw "Verified local alias '$expectedAlias' is not present in Docker." }
        Assert-LockedImageDescriptor $aliasInfo $image
    }

    foreach ($item in $Imports) {
        $lockedImages = @($PinnedLock.images | Where-Object { $_.name -ceq $item.name })
        if ($lockedImages.Count -ne 1) { throw "Fallback image '$($item.name)' is not in the image lock." }
        $lockedImage = $lockedImages[0]
        if ($item.indexDigest -cne $lockedImage.indexDigest -or
            $item.linuxAmd64Digest -cne $lockedImage.linuxAmd64Digest -or
            $item.alias -cne (Get-ExpectedLocalAlias $lockedImage $PinnedLock)) {
            throw "Fallback image '$($item.name)' is not mapped to its exact locked local alias."
        }
        $expectedServices = @($lockedImage.services | Sort-Object)
        $reportedServices = @($item.services | Sort-Object)
        if ($expectedServices.Count -ne $reportedServices.Count -or
            @($expectedServices | Where-Object { $_ -notin $reportedServices }).Count -gt 0) {
            throw "Fallback image '$($item.name)' service mapping does not match the image lock."
        }
        $usedServices = @($serviceProperties | Where-Object { $_.Value.image -ceq $item.alias } | ForEach-Object { $_.Name } | Sort-Object)
        if ($usedServices.Count -ne $expectedServices.Count -or
            @($expectedServices | Where-Object { $_ -notin $usedServices }).Count -gt 0) {
            throw "Fallback alias '$($item.alias)' is not applied to exactly its locked services."
        }
    }
}

function Get-ComposeConfig {
    param([string[]]$DockerPrefix, [string[]]$ComposeArgs)

    $raw = & docker @DockerPrefix @ComposeArgs 2>$null
    $composeExit = $LASTEXITCODE
    if ($composeExit -ne 0) { throw "Could not resolve Compose configuration (exit $composeExit)." }
    try {
        return ($raw -join "`n") | ConvertFrom-Json
    } catch {
        throw 'Resolved Compose configuration is not valid JSON.'
    }
}

$contextArgs = @('context', 'show')
$contextName = & docker @contextArgs
if ($LASTEXITCODE -ne 0) { throw 'Could not read the selected Docker context.' }
$endpointArgs = @('context', 'inspect', $contextName, '--format', '{{.Endpoints.docker.Host}}')
$dockerEndpoint = & docker @endpointArgs
if ($LASTEXITCODE -ne 0) { throw "Could not read the Docker endpoint for context '$contextName'." }
if ($contextName -cne 'desktop-linux' -or $dockerEndpoint -cne 'npipe:////./pipe/dockerDesktopLinuxEngine') {
    throw "Opik local deployment requires the verified Docker Desktop Linux endpoint; current context '$contextName' is not that endpoint."
}

$tempBase = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath()).TrimEnd([System.IO.Path]::DirectorySeparatorChar, [System.IO.Path]::AltDirectorySeparatorChar)
$tempRoot = Join-Path $tempBase "personal-agent-opik-$([guid]::NewGuid().ToString('N'))"
$resolvedTempRoot = [System.IO.Path]::GetFullPath($tempRoot)
if (-not [System.IO.Path]::GetDirectoryName($resolvedTempRoot).Equals($tempBase, [System.StringComparison]::OrdinalIgnoreCase) -or
    -not [System.IO.Path]::GetFileName($resolvedTempRoot).StartsWith('personal-agent-opik-', [System.StringComparison]::OrdinalIgnoreCase)) {
    throw 'Refusing to create deployment temporary files outside the system temp directory.'
}
New-Item -ItemType Directory -Path $resolvedTempRoot | Out-Null
$dockerConfigDirectory = Join-Path $resolvedTempRoot 'docker-config'
New-Item -ItemType Directory -Path $dockerConfigDirectory | Out-Null
[System.IO.File]::WriteAllText((Join-Path $dockerConfigDirectory 'config.json'), '{"auths":{}}', [System.Text.UTF8Encoding]::new($false))
$dockerPrefix = @('--config', $dockerConfigDirectory, '--host', $dockerEndpoint)
$previousOpikVersion = $env:OPIK_VERSION
$previousNginxPort = $env:NGINX_PORT
$env:OPIK_VERSION = '2.3.9'
$env:NGINX_PORT = '5173'

try {
    $engineArgs = @('info', '--format', '{{.OperatingSystem}}|{{.OSType}}')
    $engineInfo = & docker @dockerPrefix @engineArgs
    if ($LASTEXITCODE -ne 0 -or $engineInfo -cne 'Docker Desktop|linux') {
        throw "The selected Docker endpoint is not the verified Linux engine: '$engineInfo'."
    }

    switch ($Action) {
        'start' {
            $baseConfigArgs = $composeBaseArgs + @('config', '--format', 'json')
            $baseConfig = Get-ComposeConfig $dockerPrefix $baseConfigArgs
            Assert-ComposeConfig $baseConfig @() $dockerPrefix $lock

            # Explicit services avoid evaluation workers, demo generation, and OTLP host ports.
            $startArgs = $composeBaseArgs + @('up', '--detach', '--no-build', '--pull', 'missing', 'frontend', 'mc')
            & docker @dockerPrefix @startArgs
            $startExit = $LASTEXITCODE
            if ($startExit -eq 0) { break }

            $missingImages = @(Get-MissingLockedImages $dockerPrefix $lock)
            if ($missingImages.Count -eq 0) {
                throw "Docker Compose start failed with exit $startExit although every locked remote image digest is present locally."
            }

            $imports = [System.Collections.Generic.List[object]]::new()
            foreach ($image in $missingImages) {
                $helperArgs = @(
                    '-ImageName', $image.name,
                    '-LockPath', $lockPath,
                    '-DockerConfigDirectory', $dockerConfigDirectory,
                    '-DockerEndpoint', $dockerEndpoint,
                    '-TempDirectory', $resolvedTempRoot
                )
                $import = & $helperPath @helperArgs
                if ($LASTEXITCODE -ne 0 -or $null -eq $import) { throw "Pinned image fallback failed for '$($image.name)'." }
                $imports.Add($import)
            }

            $overridePath = Join-Path $resolvedTempRoot 'compose.local-images.yaml'
            Write-ImageOverride $imports.ToArray() $overridePath
            $fallbackBaseArgs = $composeBaseArgs + @('-f', $overridePath)
            $fallbackConfigArgs = $fallbackBaseArgs + @('config', '--format', 'json')
            $fallbackConfig = Get-ComposeConfig $dockerPrefix $fallbackConfigArgs
            Assert-ComposeConfig $fallbackConfig $imports.ToArray() $dockerPrefix $lock

            $fallbackStartArgs = $fallbackBaseArgs + @('up', '--detach', '--no-build', '--pull', 'never', 'frontend', 'mc')
            & docker @dockerPrefix @fallbackStartArgs
            if ($LASTEXITCODE -ne 0) { throw "Docker Compose start with verified local aliases failed (exit $LASTEXITCODE)." }
            break
        }
        'start-local' {
            $baseConfigArgs = $composeBaseArgs + @('config', '--format', 'json')
            $baseConfig = Get-ComposeConfig $dockerPrefix $baseConfigArgs
            Assert-ComposeConfig $baseConfig @() $dockerPrefix $lock

            $localState = Get-LocalImageOverrides $dockerPrefix $lock
            if ($localState.missing.Count -gt 0) {
                foreach ($missing in $localState.missing) {
                    Write-Output "Missing locked image: $($missing.image) ($($missing.reason))"
                }
                throw 'start-local aborted because at least one exact locked image is unavailable locally.'
            }

            $startLocalArgs = $composeBaseArgs
            if ($localState.overrides.Count -gt 0) {
                $localOverridePath = Join-Path $resolvedTempRoot 'compose.local-images.yaml'
                Write-ImageOverride $localState.overrides $localOverridePath
                $startLocalArgs += @('-f', $localOverridePath)
            }
            $effectiveConfigArgs = $startLocalArgs + @('config', '--format', 'json')
            $effectiveConfig = Get-ComposeConfig $dockerPrefix $effectiveConfigArgs
            Assert-ComposeConfig $effectiveConfig $localState.overrides $dockerPrefix $lock

            $startLocalUpArgs = $startLocalArgs + @('up', '--detach', '--no-build', '--pull', 'never', 'frontend', 'mc')
            & docker @dockerPrefix @startLocalUpArgs
            if ($LASTEXITCODE -ne 0) { throw "Compose start-local failed (exit $LASTEXITCODE)." }
            break
        }
        'stop' {
            $stopArgs = $composeBaseArgs + @('stop')
            & docker @dockerPrefix @stopArgs
        }
        'status' {
            $statusArgs = $composeBaseArgs + @('ps', '--all')
            & docker @dockerPrefix @statusArgs
        }
        'config' {
            $configArgs = $composeBaseArgs + @('config', '--format', 'json')
            $resolvedConfig = Get-ComposeConfig $dockerPrefix $configArgs
            Assert-ComposeConfig $resolvedConfig @() $dockerPrefix $lock
            $summary = Get-PersonalOpikComposeSummary $resolvedConfig
            $summary | ConvertTo-Json -Depth 6
        }
        'images' {
            $imageArgs = $composeBaseArgs + @('images', '--format', 'json')
            & docker @dockerPrefix @imageArgs
        }
    }
    if ($LASTEXITCODE -ne 0) { throw "Docker Compose $Action failed (exit $LASTEXITCODE)." }
} finally {
    if ($null -eq $previousOpikVersion) {
        Remove-Item Env:\OPIK_VERSION -ErrorAction SilentlyContinue
    } else {
        $env:OPIK_VERSION = $previousOpikVersion
    }
    if ($null -eq $previousNginxPort) {
        Remove-Item Env:\NGINX_PORT -ErrorAction SilentlyContinue
    } else {
        $env:NGINX_PORT = $previousNginxPort
    }
    if (Test-Path -LiteralPath $resolvedTempRoot -PathType Container) {
        $tempRootForRemoval = [System.IO.Path]::GetFullPath((Resolve-Path -LiteralPath $resolvedTempRoot).Path)
        if ([System.IO.Path]::GetDirectoryName($tempRootForRemoval).Equals($tempBase, [System.StringComparison]::OrdinalIgnoreCase) -and
            [System.IO.Path]::GetFileName($tempRootForRemoval).StartsWith('personal-agent-opik-', [System.StringComparison]::OrdinalIgnoreCase)) {
            Remove-Item -LiteralPath $tempRootForRemoval -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
