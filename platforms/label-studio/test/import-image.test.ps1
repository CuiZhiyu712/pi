#requires -Version 7.0
$ErrorActionPreference = 'Stop'
$platformRoot = Split-Path -Parent $PSScriptRoot
$deploymentPath = Join-Path $platformRoot 'label-studio.ps1'
$commonPath = Join-Path $platformRoot 'common.ps1'
$importPath = Join-Path $platformRoot 'import-image.ps1'
$lockPath = Join-Path $platformRoot 'upstream.lock.json'
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path

function Assert-True {
    param([bool]$Condition, [string]$Message)

    if (-not $Condition) { throw $Message }
}

function Assert-Throws {
    param([scriptblock]$Action, [string]$Message)

    try {
        & $Action
    } catch {
        return
    }
    throw $Message
}

function Get-Sha256Hex {
    param([byte[]]$Bytes)

    return [Convert]::ToHexString([System.Security.Cryptography.SHA256]::HashData($Bytes)).ToLowerInvariant()
}

function Write-SyntheticBlob {
    param([string]$Layout, [byte[]]$Bytes)

    $hex = Get-Sha256Hex -Bytes $Bytes
    $path = Join-Path $Layout "blobs\sha256\$hex"
    [System.IO.Directory]::CreateDirectory((Split-Path -Parent $path)) | Out-Null
    [System.IO.File]::WriteAllBytes($path, $Bytes)
    return [pscustomobject]@{ Digest = "sha256:$hex"; Size = $Bytes.Length }
}

function Write-SyntheticJson {
    param([string]$Path, [object]$Value)

    $json = ConvertTo-Json -InputObject $Value -Depth 20 -Compress
    [System.IO.File]::WriteAllText($Path, $json, [System.Text.UTF8Encoding]::new($false))
}

function New-SyntheticOciLayout {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$SourceReference,
        [string]$Architecture = 'amd64'
    )

    [System.IO.Directory]::CreateDirectory($Path) | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $Path 'oci-layout'), '{"imageLayoutVersion":"1.0.0"}', [System.Text.UTF8Encoding]::new($false))
    $configBytes = [System.Text.Encoding]::UTF8.GetBytes('{"os":"linux","architecture":"' + $Architecture + '"}')
    $config = Write-SyntheticBlob -Layout $Path -Bytes $configBytes
    $layer = Write-SyntheticBlob -Layout $Path -Bytes ([System.Text.Encoding]::UTF8.GetBytes('synthetic layer bytes'))
    $manifest = [ordered]@{
        schemaVersion = 2
        mediaType = 'application/vnd.oci.image.manifest.v1+json'
        config = [ordered]@{ mediaType = 'application/vnd.oci.image.config.v1+json'; digest = $config.Digest; size = $config.Size }
        layers = @([ordered]@{ mediaType = 'application/vnd.oci.image.layer.v1.tar'; digest = $layer.Digest; size = $layer.Size })
    }
    $manifestJson = ConvertTo-Json -InputObject $manifest -Depth 20 -Compress
    $manifestBytes = [System.Text.Encoding]::UTF8.GetBytes($manifestJson)
    $manifestDescriptor = Write-SyntheticBlob -Layout $Path -Bytes $manifestBytes
    $index = [ordered]@{
        schemaVersion = 2
        manifests = @([ordered]@{
            mediaType = $manifest.mediaType
            digest = $manifestDescriptor.Digest
            size = $manifestDescriptor.Size
            annotations = [ordered]@{ 'org.opencontainers.image.ref.name' = $SourceReference }
        })
    }
    Write-SyntheticJson -Path (Join-Path $Path 'index.json') -Value $index
    return [pscustomobject]@{
        Layout = $Path
        SourceReference = $SourceReference
        ManifestDigest = $manifestDescriptor.Digest
        ConfigDigest = $config.Digest
        LayerDigest = $layer.Digest
    }
}

if (-not [System.IO.File]::Exists($importPath)) { throw 'Label Studio import helper is missing.' }
$tokens = $null
$errors = $null
[System.Management.Automation.Language.Parser]::ParseFile($importPath, [ref]$tokens, [ref]$errors) | Out-Null
if ($errors.Count -gt 0) { throw 'The Label Studio import helper does not parse.' }

. $commonPath
. $deploymentPath
. $importPath
$script:actualBoundedProcess = (Get-Command Invoke-LabelStudioBoundedProcess -CommandType Function).ScriptBlock
$lock = Get-LabelStudioLock -Path $lockPath
$sourceReference = "$($lock.image.repository)@sha256:$('0' * 64)"
Assert-True ($lock.imageImportTool.version -ceq '0.22.1') 'The crane version is not pinned.'
Assert-True ($lock.imageImportTool.archiveSha256 -ceq '0e073ea8192c3b8442ec8aaf44d53c1050a09084669fae3a6ceb0f2026cf8b21') 'The official Windows crane archive checksum changed.'
Assert-True ($lock.imageImportTool.license -ceq 'Apache-2.0') 'The crane license is not recorded.'
$wrongToolLock = $lock | ConvertTo-Json -Depth 12 | ConvertFrom-Json
$wrongToolLock.imageImportTool.archiveSha256 = 'sha256-not-pinned'
Assert-Throws { Assert-LabelStudioLock -Lock $wrongToolLock } 'An unlocked crane archive checksum was accepted.'

$syntheticRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('label-studio-import-test-' + [Guid]::NewGuid().ToString('N'))
$validPath = Join-Path $syntheticRoot 'valid-layout'
$validFixture = New-SyntheticOciLayout -Path $validPath -SourceReference $sourceReference
$syntheticLock = $lock | ConvertTo-Json -Depth 12 | ConvertFrom-Json
$syntheticLock.image.linuxAmd64Digest = $validFixture.ManifestDigest
$syntheticLock.image.reference = "$($lock.image.repository):$($lock.image.tag)@$($validFixture.ManifestDigest)"
$sourceReference = "$($lock.image.repository)@$($validFixture.ManifestDigest)"
$validIndexPath = Join-Path $validPath 'index.json'
$validIndex = Get-Content -LiteralPath $validIndexPath -Raw | ConvertFrom-Json
$validIndex.manifests[0].annotations.'org.opencontainers.image.ref.name' = $sourceReference
Write-SyntheticJson -Path $validIndexPath -Value $validIndex
$validSummary = Assert-LabelStudioOciLayout -LayoutDirectory $validPath -SourceReference $sourceReference -Lock $syntheticLock
Assert-True ($validSummary.ManifestDigest -ceq $syntheticLock.image.linuxAmd64Digest) 'The validated OCI manifest digest does not match the synthetic lock.'
Assert-True ($validSummary.Platform -ceq 'linux/amd64') 'The validated OCI image platform is not linux/amd64.'

$wrongDigestPath = Join-Path $syntheticRoot 'wrong-manifest-digest'
$wrongDigestFixture = New-SyntheticOciLayout -Path $wrongDigestPath -SourceReference $sourceReference
$wrongDigestIndexPath = Join-Path $wrongDigestPath 'index.json'
$wrongDigestIndex = Get-Content -LiteralPath $wrongDigestIndexPath -Raw | ConvertFrom-Json
$wrongDigestIndex.manifests[0].digest = 'sha256:' + ('0' * 64)
Write-SyntheticJson -Path $wrongDigestIndexPath -Value $wrongDigestIndex
Assert-Throws { Assert-LabelStudioOciLayout -LayoutDirectory $wrongDigestPath -SourceReference $sourceReference -Lock $syntheticLock } 'An OCI manifest with the wrong locked digest was accepted.'

$multiManifestPath = Join-Path $syntheticRoot 'multiple-manifests'
$null = New-SyntheticOciLayout -Path $multiManifestPath -SourceReference $sourceReference
$multiIndexPath = Join-Path $multiManifestPath 'index.json'
$multiIndex = Get-Content -LiteralPath $multiIndexPath -Raw | ConvertFrom-Json
$multiIndex.manifests += $multiIndex.manifests[0]
Write-SyntheticJson -Path $multiIndexPath -Value $multiIndex
Assert-Throws { Assert-LabelStudioOciLayout -LayoutDirectory $multiManifestPath -SourceReference $sourceReference -Lock $syntheticLock } 'An OCI layout with multiple manifest entries was accepted.'

$wrongReferencePath = Join-Path $syntheticRoot 'wrong-reference'
$null = New-SyntheticOciLayout -Path $wrongReferencePath -SourceReference 'registry-1.docker.io/other/image@sha256:deadbeef'
$wrongReferenceIndexPath = Join-Path $wrongReferencePath 'index.json'
$wrongReferenceIndex = Get-Content -LiteralPath $wrongReferenceIndexPath -Raw | ConvertFrom-Json
$wrongReferenceManifestPath = Join-Path $wrongReferencePath ('blobs\sha256\' + $wrongReferenceIndex.manifests[0].digest.Substring(7))
$wrongReferenceManifestDigest = (Get-FileHash -Algorithm SHA256 -LiteralPath $wrongReferenceManifestPath).Hash.ToLowerInvariant()
$wrongReferenceIndex.manifests[0].digest = "sha256:$wrongReferenceManifestDigest"
$wrongReferenceIndex.manifests[0].size = (Get-Item -LiteralPath $wrongReferenceManifestPath).Length
Write-SyntheticJson -Path $wrongReferenceIndexPath -Value $wrongReferenceIndex
Assert-Throws { Assert-LabelStudioOciLayout -LayoutDirectory $wrongReferencePath -SourceReference $sourceReference -Lock $syntheticLock } 'An OCI reference annotation for another source was accepted.'

$wrongPlatformPath = Join-Path $syntheticRoot 'wrong-platform'
$wrongPlatformFixture = New-SyntheticOciLayout -Path $wrongPlatformPath -SourceReference $sourceReference -Architecture 'arm64'
$wrongPlatformLock = $syntheticLock | ConvertTo-Json -Depth 12 | ConvertFrom-Json
$wrongPlatformLock.image.linuxAmd64Digest = $wrongPlatformFixture.ManifestDigest
$wrongPlatformReference = "$($lock.image.repository)@$($wrongPlatformFixture.ManifestDigest)"
$wrongPlatformIndexPath = Join-Path $wrongPlatformPath 'index.json'
$wrongPlatformIndex = Get-Content -LiteralPath $wrongPlatformIndexPath -Raw | ConvertFrom-Json
$wrongPlatformIndex.manifests[0].annotations.'org.opencontainers.image.ref.name' = $wrongPlatformReference
Write-SyntheticJson -Path $wrongPlatformIndexPath -Value $wrongPlatformIndex
Assert-Throws { Assert-LabelStudioOciLayout -LayoutDirectory $wrongPlatformPath -SourceReference $wrongPlatformReference -Lock $wrongPlatformLock } 'An OCI config for a different platform was accepted.'

$wrongSizePath = Join-Path $syntheticRoot 'wrong-blob-size'
$wrongSizeFixture = New-SyntheticOciLayout -Path $wrongSizePath -SourceReference $sourceReference
$wrongSizeIndexPath = Join-Path $wrongSizePath 'index.json'
$wrongSizeIndex = Get-Content -LiteralPath $wrongSizeIndexPath -Raw | ConvertFrom-Json
$wrongSizeManifestPath = Join-Path $wrongSizePath ('blobs\sha256\' + $wrongSizeIndex.manifests[0].digest.Substring(7))
$wrongSizeManifest = Get-Content -LiteralPath $wrongSizeManifestPath -Raw | ConvertFrom-Json
$wrongSizeManifest.layers[0].size++
$wrongSizeManifestBytes = [System.Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $wrongSizeManifest -Depth 20 -Compress))
$wrongSizeDescriptor = Write-SyntheticBlob -Layout $wrongSizePath -Bytes $wrongSizeManifestBytes
$wrongSizeIndex.manifests[0].digest = $wrongSizeDescriptor.Digest
$wrongSizeIndex.manifests[0].size = $wrongSizeDescriptor.Size
$wrongSizeLock = $syntheticLock | ConvertTo-Json -Depth 12 | ConvertFrom-Json
$wrongSizeLock.image.linuxAmd64Digest = $wrongSizeDescriptor.Digest
$wrongSizeReference = "$($lock.image.repository)@$($wrongSizeDescriptor.Digest)"
$wrongSizeIndex.manifests[0].annotations.'org.opencontainers.image.ref.name' = $wrongSizeReference
Write-SyntheticJson -Path $wrongSizeIndexPath -Value $wrongSizeIndex
Assert-Throws { Assert-LabelStudioOciLayout -LayoutDirectory $wrongSizePath -SourceReference $wrongSizeReference -Lock $wrongSizeLock } 'An OCI blob with a descriptor size mismatch was accepted.'

$invalidSizePath = Join-Path $syntheticRoot 'invalid-blob-size'
$null = New-SyntheticOciLayout -Path $invalidSizePath -SourceReference $sourceReference
$invalidSizeIndexPath = Join-Path $invalidSizePath 'index.json'
$invalidSizeIndex = Get-Content -LiteralPath $invalidSizeIndexPath -Raw | ConvertFrom-Json
$invalidSizeManifestPath = Join-Path $invalidSizePath ('blobs\sha256\' + $invalidSizeIndex.manifests[0].digest.Substring(7))
$invalidSizeManifest = Get-Content -LiteralPath $invalidSizeManifestPath -Raw | ConvertFrom-Json
$invalidSizeManifest.config.size = 'not-an-integer'
$invalidSizeManifestBytes = [System.Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $invalidSizeManifest -Depth 20 -Compress))
$invalidSizeDescriptor = Write-SyntheticBlob -Layout $invalidSizePath -Bytes $invalidSizeManifestBytes
$invalidSizeIndex.manifests[0].digest = $invalidSizeDescriptor.Digest
$invalidSizeIndex.manifests[0].size = $invalidSizeDescriptor.Size
$invalidSizeLock = $syntheticLock | ConvertTo-Json -Depth 12 | ConvertFrom-Json
$invalidSizeLock.image.linuxAmd64Digest = $invalidSizeDescriptor.Digest
$invalidSizeReference = "$($lock.image.repository)@$($invalidSizeDescriptor.Digest)"
$invalidSizeIndex.manifests[0].annotations.'org.opencontainers.image.ref.name' = $invalidSizeReference
Write-SyntheticJson -Path $invalidSizeIndexPath -Value $invalidSizeIndex
Assert-Throws { Assert-LabelStudioOciLayout -LayoutDirectory $invalidSizePath -SourceReference $invalidSizeReference -Lock $invalidSizeLock } 'A non-integer OCI blob size was accepted.'

$badBlobPath = Join-Path $syntheticRoot 'bad-blob'
$badBlobFixture = New-SyntheticOciLayout -Path $badBlobPath -SourceReference $sourceReference
[System.IO.File]::WriteAllText((Join-Path $badBlobPath ('blobs\sha256\' + $badBlobFixture.LayerDigest.Substring(7))), 'corrupted layer bytes')
Assert-Throws { Assert-LabelStudioOciLayout -LayoutDirectory $badBlobPath -SourceReference $sourceReference -Lock $syntheticLock } 'A blob whose bytes do not match its digest was accepted.'

$extraBlobPath = Join-Path $syntheticRoot 'extra-blob'
$null = New-SyntheticOciLayout -Path $extraBlobPath -SourceReference $sourceReference
$extraBlobName = 'f' * 64
[System.IO.File]::WriteAllText((Join-Path $extraBlobPath "blobs\sha256\$extraBlobName"), 'unreferenced')
Assert-Throws { Assert-LabelStudioOciLayout -LayoutDirectory $extraBlobPath -SourceReference $sourceReference -Lock $syntheticLock } 'An unreferenced extra OCI blob was accepted.'

$traversalPath = Join-Path $syntheticRoot 'path-traversal'
$null = New-SyntheticOciLayout -Path $traversalPath -SourceReference $sourceReference
$traversalIndexPath = Join-Path $traversalPath 'index.json'
$traversalIndex = Get-Content -LiteralPath $traversalIndexPath -Raw | ConvertFrom-Json
$manifestPath = Join-Path $traversalPath ('blobs\sha256\' + $traversalIndex.manifests[0].digest.Substring(7))
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
$manifest.config.digest = '../../outside'
$traversalManifestBytes = [System.Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $manifest -Depth 20 -Compress))
$traversalDescriptor = Write-SyntheticBlob -Layout $traversalPath -Bytes $traversalManifestBytes
$traversalIndex.manifests[0].digest = $traversalDescriptor.Digest
$traversalIndex.manifests[0].size = $traversalDescriptor.Size
Write-SyntheticJson -Path $traversalIndexPath -Value $traversalIndex
$traversalLock = $syntheticLock | ConvertTo-Json -Depth 12 | ConvertFrom-Json
$traversalLock.image.linuxAmd64Digest = $traversalDescriptor.Digest
$traversalReference = "$($lock.image.repository)@$($traversalDescriptor.Digest)"
$traversalIndex = Get-Content -LiteralPath $traversalIndexPath -Raw | ConvertFrom-Json
$traversalIndex.manifests[0].annotations.'org.opencontainers.image.ref.name' = $traversalReference
Write-SyntheticJson -Path $traversalIndexPath -Value $traversalIndex
Assert-Throws { Assert-LabelStudioOciLayout -LayoutDirectory $traversalPath -SourceReference $traversalReference -Lock $traversalLock } 'An OCI blob path escape was accepted.'

$configRoot = Join-Path $syntheticRoot 'docker-config'
$dockerConfigDirectory = New-LabelStudioCraneDockerConfig -Directory $configRoot
$dockerConfigPath = Join-Path $dockerConfigDirectory 'config.json'
Assert-True ([System.IO.File]::Exists($dockerConfigPath)) 'The crane Docker config file was not created.'
$dockerConfig = Get-Content -LiteralPath $dockerConfigPath -Raw | ConvertFrom-Json
Assert-True (@($dockerConfig.auths.PSObject.Properties).Count -eq 0) 'The crane Docker config contains credentials.'
$beforeDockerConfig = $env:DOCKER_CONFIG
$beforeHome = $env:HOME
$beforeUserProfile = $env:USERPROFILE
$proxyVariables = @{
    HTTPS_PROXY = 'http://proxy-user:proxy-password@proxy.invalid:8080'
    NO_PROXY = 'registry-1.docker.io'
    USERPROFILE = 'C:\synthetic\must-not-be-used'
}
$craneEnvironment = New-LabelStudioCraneProcessEnvironment -DockerConfigDirectory $dockerConfigDirectory -ProxyVariables $proxyVariables
Assert-True ($craneEnvironment['DOCKER_CONFIG'] -ceq $dockerConfigDirectory) 'crane does not receive the empty isolated Docker config.'
Assert-True (-not $craneEnvironment.ContainsKey('HOME') -and -not $craneEnvironment.ContainsKey('USERPROFILE')) 'crane environment rewrites a user home path.'
Assert-True ($env:DOCKER_CONFIG -ceq $beforeDockerConfig -and $env:HOME -ceq $beforeHome -and $env:USERPROFILE -ceq $beforeUserProfile) 'Preparing the crane child environment changed the caller environment.'

$resolvedCachePath = Resolve-LabelStudioExternalPath -Candidate (Join-Path $syntheticRoot 'public-cache') -RepositoryRoot $repositoryRoot
Assert-True ([System.IO.Path]::IsPathRooted($resolvedCachePath)) 'The crane cache path is not absolute.'
Assert-Throws { Resolve-LabelStudioExternalPath -Candidate (Join-Path $repositoryRoot 'synthetic-cache') -RepositoryRoot $repositoryRoot } 'A repository-local crane cache path was accepted.'
Assert-Throws { Resolve-LabelStudioExternalPath -Candidate 'relative-cache' -RepositoryRoot $repositoryRoot } 'A relative crane cache path was accepted.'

$diagnosticScript = Join-Path $syntheticRoot 'synthetic-error.ps1'
[System.IO.File]::WriteAllLines($diagnosticScript, @(
    "[Console]::Error.WriteLine('GET https://synthetic-user:synthetic-password@registry-1.docker.io/v2/layer?X-Amz=signature-secret: 403 Forbidden')"
    'exit 17'
), [System.Text.UTF8Encoding]::new($false))
$emptyProcessEnvironment = [System.Collections.Generic.Dictionary[string, string]]::new([System.StringComparer]::OrdinalIgnoreCase)
$diagnosticError = $null
try {
    & $script:actualBoundedProcess -ExecutablePath 'pwsh.exe' -Arguments @('-NoLogo', '-NoProfile', '-File', $diagnosticScript) -Environment $emptyProcessEnvironment -TimeoutSeconds 30 | Out-Null
} catch {
    $diagnosticError = $_.Exception.Message
}
Assert-True ($diagnosticError -match 'http-status' -and $diagnosticError -match '403') "A native import-tool failure did not return the safe HTTP summary: '$diagnosticError'."
foreach ($secretValue in @('synthetic-user', 'synthetic-password', 'signature-secret', '/v2/layer')) {
    Assert-True (-not $diagnosticError.Contains($secretValue)) 'A native import-tool diagnostic exposed URL credentials, path, or query data.'
}
$stdinScript = Join-Path $syntheticRoot 'synthetic-stdin.ps1'
[System.IO.File]::WriteAllLines($stdinScript, @(
    '$stdinValue = [Console]::In.ReadToEnd()'
    'if ($stdinValue.Length -eq 0) { [Console]::Out.WriteLine("stdin-eof") } else { [Console]::Out.WriteLine("stdin-was-not-empty") }'
), [System.Text.UTF8Encoding]::new($false))
$stdinResult = & $script:actualBoundedProcess -ExecutablePath 'pwsh.exe' -Arguments @('-NoLogo', '-NoProfile', '-File', $stdinScript) -Environment $emptyProcessEnvironment -TimeoutSeconds 30
Assert-True ($stdinResult.Output -contains 'stdin-eof') 'The native import child did not receive immediate stdin EOF.'

$stdoutOverflowScript = Join-Path $syntheticRoot 'synthetic-stdout-overflow.ps1'
$stdoutContinueMarker = Join-Path $syntheticRoot 'synthetic-stdout-continued.txt'
[System.IO.File]::WriteAllLines($stdoutOverflowScript, @(
    "[Console]::Out.Write('stdout-secret-')"
    "[Console]::Out.Write('x' * 500000)"
    "[System.IO.File]::WriteAllText('$stdoutContinueMarker', 'child continued')"
    'Start-Sleep -Seconds 2'
), [System.Text.UTF8Encoding]::new($false))
$stdoutOverflowError = $null
try {
    & $script:actualBoundedProcess -ExecutablePath 'pwsh.exe' -Arguments @('-NoLogo', '-NoProfile', '-File', $stdoutOverflowScript) -Environment $emptyProcessEnvironment -TimeoutSeconds 10 | Out-Null
} catch {
    $stdoutOverflowError = $_.Exception.Message
}
Assert-True ($stdoutOverflowError -match 'category.*output-limit' -and $stdoutOverflowError -match 'stdout') 'An over-limit stdout stream did not terminate with a fixed output-limit summary.'
Assert-True (-not $stdoutOverflowError.Contains('stdout-secret')) 'An over-limit stdout stream leaked its content in the error summary.'
Assert-True (-not [System.IO.File]::Exists($stdoutContinueMarker)) 'The stdout-producing child continued after its output limit was reached.'

$stderrOverflowScript = Join-Path $syntheticRoot 'synthetic-stderr-overflow.ps1'
$stderrContinueMarker = Join-Path $syntheticRoot 'synthetic-stderr-continued.txt'
[System.IO.File]::WriteAllLines($stderrOverflowScript, @(
    "[Console]::Error.Write('stderr-secret-')"
    "[Console]::Error.Write('x' * 500000)"
    "[System.IO.File]::WriteAllText('$stderrContinueMarker', 'child continued')"
    'Start-Sleep -Seconds 2'
), [System.Text.UTF8Encoding]::new($false))
$stderrOverflowError = $null
try {
    & $script:actualBoundedProcess -ExecutablePath 'pwsh.exe' -Arguments @('-NoLogo', '-NoProfile', '-File', $stderrOverflowScript) -Environment $emptyProcessEnvironment -TimeoutSeconds 10 | Out-Null
} catch {
    $stderrOverflowError = $_.Exception.Message
}
Assert-True ($stderrOverflowError -match 'category.*output-limit' -and $stderrOverflowError -match 'stderr') 'An over-limit stderr stream did not terminate with a fixed output-limit summary.'
Assert-True (-not $stderrOverflowError.Contains('stderr-secret')) 'An over-limit stderr stream leaked its content in the error summary.'
Assert-True (-not [System.IO.File]::Exists($stderrContinueMarker)) 'The stderr-producing child continued after its output limit was reached.'

$timeoutScript = Join-Path $syntheticRoot 'synthetic-timeout.ps1'
[System.IO.File]::WriteAllLines($timeoutScript, @('Start-Sleep -Seconds 15', "Write-Output 'should-not-return'"), [System.Text.UTF8Encoding]::new($false))
$timeoutError = $null
try {
    & $script:actualBoundedProcess -ExecutablePath 'pwsh.exe' -Arguments @('-NoLogo', '-NoProfile', '-File', $timeoutScript) -Environment $emptyProcessEnvironment -TimeoutSeconds 1 | Out-Null
} catch {
    $timeoutError = $_.Exception.Message
}
Assert-True ($timeoutError -match 'category.*timeout') 'The bounded child process did not stop at its deadline.'
Assert-True (-not $timeoutError.Contains('should-not-return')) 'The bounded child process exposed output after timeout.'

$deploymentSource = Get-Content -LiteralPath $deploymentPath -Raw
Assert-True ($deploymentSource -match "ValidateSet\([^\)]*'import'") 'The explicit import action is not exposed.'
Assert-True ($deploymentSource -match "'import'\s*\{\s*Import-LabelStudioImage") 'The import action does not call only the image importer.'
$startLocalStart = $deploymentSource.IndexOf('function Start-LabelStudioLocal', [System.StringComparison]::Ordinal)
$startLocalEnd = $deploymentSource.IndexOf('function Stop-LabelStudioLocal', $startLocalStart, [System.StringComparison]::Ordinal)
$startLocalSource = $deploymentSource.Substring($startLocalStart, $startLocalEnd - $startLocalStart)
Assert-True (-not $startLocalSource.Contains('Import-LabelStudioImage')) 'start-local performs an automatic image import fallback.'
Assert-Throws { Assert-LabelStudioCraneArchiveEntries -Entries @('crane.exe', 'LICENSE', '../escape.exe') } 'A crane archive parent-directory path was accepted.'
Assert-Throws { Assert-LabelStudioCraneArchiveEntries -Entries @('crane.exe', 'LICENSE', 'C:\outside.exe') } 'A crane archive drive-qualified path was accepted.'

$badArchiveRoot = Join-Path $syntheticRoot 'bad-tool-cache'
[System.IO.Directory]::CreateDirectory($badArchiveRoot) | Out-Null
$badTool = [pscustomobject]@{
    version = '0.22.1'
    archiveUrl = 'https://example.invalid/go-containerregistry_Windows_x86_64.tar.gz'
    archiveSha256 = '0' * 64
}
$badArchivePath = Join-Path $badArchiveRoot 'go-containerregistry_Windows_x86_64.tar.gz'
[System.IO.File]::WriteAllText($badArchivePath, 'synthetic wrong archive')
$script:boundedProcessCalls = 0
function Invoke-LabelStudioBoundedProcess {
    param([string]$ExecutablePath, [string[]]$Arguments, [System.Collections.IDictionary]$Environment, [int]$TimeoutSeconds)
    $script:boundedProcessCalls++
    & $script:actualBoundedProcess @PSBoundParameters
}
Assert-Throws {
    Get-LabelStudioCraneBinary -Tool $badTool -CacheRoot $badArchiveRoot -CraneDirectory (Join-Path $badArchiveRoot 'crane')
} 'A crane archive with a mismatched checksum was accepted.'
Assert-True ($script:boundedProcessCalls -eq 0) 'A mismatched crane archive was listed, extracted, or executed before the checksum check.'

$payloadRoot = Join-Path $syntheticRoot 'tool-payload'
[System.IO.Directory]::CreateDirectory($payloadRoot) | Out-Null
foreach ($member in @('crane.exe', 'gcrane.exe', 'krane.exe', 'README.md', 'LICENSE')) {
    [System.IO.File]::WriteAllText((Join-Path $payloadRoot $member), "synthetic $member")
}
$archiveRoot = Join-Path $syntheticRoot 'valid-tool-cache'
[System.IO.Directory]::CreateDirectory($archiveRoot) | Out-Null
$archivePath = Join-Path $archiveRoot 'go-containerregistry_Windows_x86_64.tar.gz'
$tarCreate = @('-czf', $archivePath, '-C', $payloadRoot, 'crane.exe', 'gcrane.exe', 'krane.exe', 'README.md', 'LICENSE')
& tar.exe @tarCreate
if ($LASTEXITCODE -ne 0) { throw 'Could not create the synthetic crane archive fixture.' }
$validTool = [pscustomobject]@{
    version = '0.22.1'
    archiveUrl = 'https://example.invalid/go-containerregistry_Windows_x86_64.tar.gz'
    archiveSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $archivePath).Hash.ToLowerInvariant()
}
$binaryDirectory = Join-Path $archiveRoot 'extracted'
$binary = Get-LabelStudioCraneBinary -Tool $validTool -CacheRoot $archiveRoot -CraneDirectory $binaryDirectory
Assert-True ([System.IO.File]::Exists($binary.Path)) 'The verified crane executable was not extracted.'
Assert-True ([System.IO.File]::Exists($binary.LicensePath)) 'The crane license was not retained in the public cache.'
Assert-True (-not [System.IO.File]::Exists((Join-Path $binaryDirectory 'gcrane.exe')) -and
    -not [System.IO.File]::Exists((Join-Path $binaryDirectory 'krane.exe'))) 'Unneeded crane tools were extracted.'

$extraMemberRoot = Join-Path $syntheticRoot 'extra-tool-payload'
[System.IO.Directory]::CreateDirectory($extraMemberRoot) | Out-Null
foreach ($member in @('crane.exe', 'gcrane.exe', 'krane.exe', 'README.md', 'LICENSE', 'unexpected.exe')) {
    [System.IO.File]::WriteAllText((Join-Path $extraMemberRoot $member), "synthetic $member")
}
$extraArchiveRoot = Join-Path $syntheticRoot 'extra-tool-cache'
[System.IO.Directory]::CreateDirectory($extraArchiveRoot) | Out-Null
$extraArchivePath = Join-Path $extraArchiveRoot 'go-containerregistry_Windows_x86_64.tar.gz'
$extraTarCreate = @('-czf', $extraArchivePath, '-C', $extraMemberRoot, 'crane.exe', 'gcrane.exe', 'krane.exe', 'README.md', 'LICENSE', 'unexpected.exe')
& tar.exe @extraTarCreate
if ($LASTEXITCODE -ne 0) { throw 'Could not create the synthetic extra-member archive fixture.' }
$extraTool = [pscustomobject]@{
    version = '0.22.1'
    archiveUrl = 'https://example.invalid/go-containerregistry_Windows_x86_64.tar.gz'
    archiveSha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $extraArchivePath).Hash.ToLowerInvariant()
}
Assert-Throws {
    Get-LabelStudioCraneBinary -Tool $extraTool -CacheRoot $extraArchiveRoot -CraneDirectory (Join-Path $extraArchiveRoot 'extracted')
} 'A crane archive with an unexpected member was accepted.'

$script:actualOciValidator = (Get-Command Assert-LabelStudioOciLayout -CommandType Function).ScriptBlock
$script:pipelineEvents = [System.Collections.Generic.List[string]]::new()
$script:pipelineSourceLayout = $validPath
$script:pipelineLock = $syntheticLock
$script:pipelinePullArguments = @()
$script:pipelineImage = [pscustomobject]@{
    Os = 'linux'
    Architecture = 'amd64'
    RepoDigests = @("$($syntheticLock.image.repository)@$($syntheticLock.image.linuxAmd64Digest)")
}
function Get-LabelStudioImageImportPaths {
    param([object]$Lock)

    $runRoot = Join-Path $syntheticRoot ('pipeline-' + [Guid]::NewGuid().ToString('N'))
    [System.IO.Directory]::CreateDirectory($runRoot) | Out-Null
    return [pscustomobject]@{
        CacheRoot = $runRoot
        RunDirectory = $runRoot
        CraneDirectory = Join-Path $runRoot 'crane'
        LayoutDirectory = Join-Path $runRoot 'layout'
        ArchivePath = Join-Path $runRoot 'layout.tar'
        DockerConfigDirectory = Join-Path $runRoot 'docker-config'
    }
}
function Get-LabelStudioCraneBinary {
    param([object]$Tool, [string]$CacheRoot, [string]$CraneDirectory)
    return [pscustomobject]@{ Path = 'synthetic-crane.exe'; LicensePath = 'synthetic-LICENSE' }
}
function Get-LabelStudioSystemProxyVariables { return @{} }
function New-LabelStudioCraneProcessEnvironment {
    param([string]$DockerConfigDirectory, [System.Collections.IDictionary]$ProxyVariables)
    return @{ DOCKER_CONFIG = $DockerConfigDirectory }
}
function Invoke-LabelStudioBoundedProcess {
    param([string]$ExecutablePath, [string[]]$Arguments, [System.Collections.IDictionary]$Environment, [int]$TimeoutSeconds)

    $toolName = [System.IO.Path]::GetFileName($ExecutablePath)
    if ($toolName -ceq 'synthetic-crane.exe' -and $Arguments[0] -ceq 'version') {
        $script:pipelineEvents.Add('crane-version')
        return [pscustomobject]@{ ExitCode = 0; Output = @('0.22.1'); StandardError = '' }
    }
    if ($toolName -ceq 'synthetic-crane.exe' -and $Arguments[0] -ceq 'pull') {
        $script:pipelineEvents.Add('crane-pull')
        $script:pipelinePullArguments = @($Arguments)
        Copy-Item -LiteralPath $script:pipelineSourceLayout -Destination $Arguments[-1] -Recurse
        return [pscustomobject]@{ ExitCode = 0; Output = @(); StandardError = '' }
    }
    if ($toolName -ceq 'tar.exe' -and $Arguments[0] -ceq '-cf') {
        $script:pipelineEvents.Add('tar-create')
        [System.IO.File]::WriteAllText($Arguments[1], 'synthetic layout archive')
        return [pscustomobject]@{ ExitCode = 0; Output = @(); StandardError = '' }
    }
    throw 'Unexpected synthetic bounded process call.'
}
function Assert-LabelStudioOciLayout {
    param([string]$LayoutDirectory, [string]$SourceReference, [object]$Lock)
    $script:pipelineEvents.Add('oci-verified')
    & $script:actualOciValidator @PSBoundParameters
}
function Invoke-LabelStudioDocker {
    param([object]$Session, [string[]]$DockerArguments, [switch]$AllowFailure)
    $script:pipelineEvents.Add('docker-' + $DockerArguments[0])
    if ($DockerArguments[0] -cne 'load') { throw 'The import action attempted a non-load Docker operation.' }
    return [pscustomobject]@{ ExitCode = 0; Output = @() }
}
function Get-LabelStudioDockerObject {
    param([object]$Session, [string]$Kind, [string]$Name, [switch]$Optional)
    $script:pipelineEvents.Add('docker-inspect')
    if ($Kind -cne 'image' -or $Name -cne $script:pipelineLock.image.reference) { throw 'The importer did not inspect the exact locked image reference.' }
    return $script:pipelineImage
}

$pipelineOutput = @(Import-LabelStudioImage -Session ([pscustomobject]@{ Synthetic = $true }) -Lock $script:pipelineLock)
Assert-True ($script:pipelinePullArguments -contains $sourceReference) 'crane did not pull the qualified repository@child-digest reference.'
Assert-True ($script:pipelinePullArguments -contains '--platform=linux/amd64') 'crane did not pin the linux/amd64 platform.'
Assert-True ($script:pipelinePullArguments -contains '--format=oci' -and $script:pipelinePullArguments -contains '--annotate-ref') 'crane did not request an annotated OCI layout.'
Assert-True ($script:pipelinePullArguments -notcontains '--insecure' -and $script:pipelinePullArguments -notcontains '--verbose') 'The crane invocation enables insecure TLS or verbose diagnostics.'
Assert-True ($script:pipelineEvents.IndexOf('oci-verified') -lt $script:pipelineEvents.IndexOf('tar-create') -and
    $script:pipelineEvents.IndexOf('tar-create') -lt $script:pipelineEvents.IndexOf('docker-load')) 'The import pipeline did not verify the OCI layout before archiving and Docker load.'
Assert-True ($script:pipelineEvents -notcontains 'docker-start' -and $script:pipelineEvents -notcontains 'docker-run' -and $script:pipelineEvents -notcontains 'docker-create') 'The import action started or created a container.'
Assert-True ($pipelineOutput -contains "Imported and verified $($script:pipelineLock.image.reference).") 'The importer did not report the exact locked reference after post-load verification.'

$script:pipelineEvents.Clear()
$script:pipelineSourceLayout = $wrongDigestPath
Assert-Throws { Import-LabelStudioImage -Session ([pscustomobject]@{ Synthetic = $true }) -Lock $script:pipelineLock | Out-Null } 'The import pipeline loaded an invalid OCI layout.'
Assert-True ($script:pipelineEvents -notcontains 'tar-create' -and $script:pipelineEvents -notcontains 'docker-load') 'The import pipeline archived or loaded an invalid OCI layout.'

$script:pipelineEvents.Clear()
$script:pipelineSourceLayout = $validPath
$script:pipelineImage = [pscustomobject]@{ Os = 'linux'; Architecture = 'amd64'; RepoDigests = @("$($script:pipelineLock.image.repository)@sha256:$(('0' * 64))") }
Assert-Throws { Import-LabelStudioImage -Session ([pscustomobject]@{ Synthetic = $true }) -Lock $script:pipelineLock | Out-Null } 'The import pipeline accepted a loaded image without the exact locked RepoDigest.'
Assert-True ($script:pipelineEvents -contains 'docker-load' -and $script:pipelineEvents -contains 'docker-inspect') 'The import pipeline skipped post-load inspection.'
Assert-True ($script:pipelineEvents -notcontains 'docker-start' -and $script:pipelineEvents -notcontains 'docker-run' -and $script:pipelineEvents -notcontains 'docker-create') 'A failed post-load policy check started or created a container.'

Write-Output 'Label Studio image import tests passed.'
