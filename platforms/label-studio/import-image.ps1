# Downloads, verifies, and imports the one locked Label Studio image without starting it.

function Resolve-LabelStudioExternalPath {
    param(
        [Parameter(Mandatory = $true)][string]$Candidate,
        [Parameter(Mandatory = $true)][string]$RepositoryRoot
    )

    if (-not [System.IO.Path]::IsPathRooted($Candidate)) { throw 'The Label Studio image import path must be absolute.' }
    $fullPath = [System.IO.Path]::GetFullPath($Candidate)
    $fullRepositoryRoot = [System.IO.Path]::GetFullPath($RepositoryRoot).TrimEnd([char[]]@('\', '/'))
    $repositoryPrefix = $fullRepositoryRoot + [System.IO.Path]::DirectorySeparatorChar
    if ([string]::Equals($fullPath, $fullRepositoryRoot, [System.StringComparison]::OrdinalIgnoreCase) -or
        $fullPath.StartsWith($repositoryPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'The Label Studio image import cache must be outside the repository.'
    }
    return $fullPath
}

function Assert-LabelStudioPathHasNoReparsePoint {
    param([Parameter(Mandatory = $true)][string]$Path)

    $current = [System.IO.Path]::GetFullPath($Path)
    while (-not [string]::IsNullOrWhiteSpace($current)) {
        if ([System.IO.Directory]::Exists($current) -or [System.IO.File]::Exists($current)) {
            $item = Get-Item -LiteralPath $current -Force -ErrorAction Stop
            if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
                throw 'The Label Studio image import path crosses a reparse point.'
            }
        }
        $parent = [System.IO.Directory]::GetParent($current)
        if ($null -eq $parent) { break }
        $current = $parent.FullName
    }
}

function Get-LabelStudioImageImportPaths {
    param([Parameter(Mandatory = $true)][object]$Lock)

    $localApplicationData = [System.Environment]::GetFolderPath([System.Environment+SpecialFolder]::LocalApplicationData)
    if ([string]::IsNullOrWhiteSpace($localApplicationData)) { throw 'LocalApplicationData is unavailable for the Label Studio import cache.' }
    $repositoryRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
    $cacheRoot = Resolve-LabelStudioExternalPath -Candidate (Join-Path $localApplicationData 'personal-agent\cache\label-studio\crane\0.22.1') -RepositoryRoot $repositoryRoot
    Assert-LabelStudioPathHasNoReparsePoint -Path $cacheRoot
    [System.IO.Directory]::CreateDirectory($cacheRoot) | Out-Null
    Assert-LabelStudioPathHasNoReparsePoint -Path $cacheRoot

    $runName = 'image-' + $Lock.image.linuxAmd64Digest.Substring(7, 12) + '-' + [Guid]::NewGuid().ToString('N')
    $runDirectory = Join-Path $cacheRoot $runName
    if ([System.IO.Directory]::Exists($runDirectory) -or [System.IO.File]::Exists($runDirectory)) {
        throw 'The unique Label Studio image import cache path already exists.'
    }
    [System.IO.Directory]::CreateDirectory($runDirectory) | Out-Null
    Assert-LabelStudioPathHasNoReparsePoint -Path $runDirectory
    return [pscustomobject]@{
        CacheRoot = $cacheRoot
        RunDirectory = $runDirectory
        CraneDirectory = Join-Path $runDirectory 'crane'
        LayoutDirectory = Join-Path $runDirectory 'oci-layout'
        ArchivePath = Join-Path $runDirectory 'label-studio-image.tar'
        DockerConfigDirectory = Join-Path $runDirectory 'docker-config'
    }
}

function New-LabelStudioCraneDockerConfig {
    param([Parameter(Mandatory = $true)][string]$Directory)

    if (-not [System.IO.Path]::IsPathRooted($Directory)) { throw 'The crane Docker config path must be absolute.' }
    if ([System.IO.Directory]::Exists($Directory) -or [System.IO.File]::Exists($Directory)) {
        throw 'The unique crane Docker config path already exists.'
    }
    [System.IO.Directory]::CreateDirectory($Directory) | Out-Null
    $configPath = Join-Path $Directory 'config.json'
    [System.IO.File]::WriteAllText($configPath, '{"auths":{}}', [System.Text.UTF8Encoding]::new($false))
    Assert-LabelStudioPathHasNoReparsePoint -Path $configPath
    return [System.IO.Path]::GetFullPath($Directory)
}

function Get-LabelStudioSystemProxyVariables {
    $proxy = [System.Net.Http.HttpClient]::DefaultProxy
    if ($null -eq $proxy) { return @{} }

    $proxyUris = [System.Collections.Generic.List[string]]::new()
    $directHosts = [System.Collections.Generic.List[string]]::new()
    foreach ($target in @([uri]'https://registry-1.docker.io/v2/', [uri]'https://auth.docker.io/token')) {
        try {
            if ($proxy.IsBypassed($target)) {
                $directHosts.Add($target.DnsSafeHost)
                continue
            }
            $proxyUri = $proxy.GetProxy($target)
        } catch {
            throw 'Could not map the system HTTPS proxy for the Label Studio image registry.'
        }
        if ($null -eq $proxyUri -or [string]::Equals($proxyUri.AbsoluteUri, $target.AbsoluteUri, [System.StringComparison]::OrdinalIgnoreCase)) {
            $directHosts.Add($target.DnsSafeHost)
            continue
        }
        if (-not $proxyUris.Contains($proxyUri.AbsoluteUri)) { $proxyUris.Add($proxyUri.AbsoluteUri) }
    }
    if ($proxyUris.Count -gt 1) { throw 'The system proxy uses host-specific routes that crane cannot represent safely.' }

    $variables = @{}
    if ($proxyUris.Count -eq 1) { $variables['HTTPS_PROXY'] = $proxyUris[0] }
    if ($directHosts.Count -gt 0) { $variables['NO_PROXY'] = [string]::Join(',', $directHosts.ToArray()) }
    return $variables
}

function New-LabelStudioCraneProcessEnvironment {
    param(
        [Parameter(Mandatory = $true)][string]$DockerConfigDirectory,
        [Parameter(Mandatory = $true)][System.Collections.IDictionary]$ProxyVariables
    )

    $configDirectory = [System.IO.Path]::GetFullPath($DockerConfigDirectory)
    $configPath = Join-Path $configDirectory 'config.json'
    if (-not [System.IO.File]::Exists($configPath) -or
        (Get-Content -LiteralPath $configPath -Raw) -cne '{"auths":{}}') {
        throw 'The crane child process requires the dedicated empty Docker auth config.'
    }
    $environment = [System.Collections.Generic.Dictionary[string, string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    $environment['DOCKER_CONFIG'] = $configDirectory
    foreach ($name in @('HTTPS_PROXY', 'NO_PROXY')) {
        if ($ProxyVariables.Contains($name)) {
            $value = [string]$ProxyVariables[$name]
            if (-not [string]::IsNullOrWhiteSpace($value)) { $environment[$name] = $value }
        }
    }
    return $environment
}

function Invoke-LabelStudioBoundedProcess {
    param(
        [Parameter(Mandatory = $true)][string]$ExecutablePath,
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][System.Collections.IDictionary]$Environment,
        [Parameter(Mandatory = $true)][ValidateRange(1, 7200)][int]$TimeoutSeconds
    )

    $startInfo = [System.Diagnostics.ProcessStartInfo]::new()
    $startInfo.FileName = $ExecutablePath
    $startInfo.UseShellExecute = $false
    $startInfo.CreateNoWindow = $true
    $startInfo.RedirectStandardInput = $true
    $startInfo.RedirectStandardOutput = $true
    $startInfo.RedirectStandardError = $true
    foreach ($argument in $Arguments) { $startInfo.ArgumentList.Add($argument) }
    foreach ($name in @('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY')) { [void]$startInfo.Environment.Remove($name) }
    foreach ($name in $Environment.Keys) { $startInfo.Environment[[string]$name] = [string]$Environment[$name] }

    $maximumCapturedCharactersPerStream = 65536
    $readChunkCharacters = 4096
    $timeoutMilliseconds = $TimeoutSeconds * 1000
    # Reserve part of the same deadline to stop the child and close its redirected pipes.
    $terminationReserveMilliseconds = [Math]::Min(1000, [Math]::Max(100, [int][Math]::Floor($timeoutMilliseconds / 10)))
    $workDeadlineMilliseconds = $timeoutMilliseconds - $terminationReserveMilliseconds
    $stopwatch = [System.Diagnostics.Stopwatch]::StartNew()
    $process = [System.Diagnostics.Process]::new()
    $process.StartInfo = $startInfo
    try {
        if (-not $process.Start()) { throw 'process-start-failed' }
    } catch {
        $process.Dispose()
        throw 'Could not start the pinned Label Studio image import tool; details were suppressed.'
    }
    try {
        $process.StandardInput.Close()
    } catch {
        try {
            if (-not $process.HasExited) { $process.Kill($true) }
            $cleanupDeadlineMilliseconds = [Math]::Min($timeoutMilliseconds, [int]$stopwatch.ElapsedMilliseconds + $terminationReserveMilliseconds)
            $remainingDeadlineMilliseconds = [Math]::Max(0, $cleanupDeadlineMilliseconds - [int]$stopwatch.ElapsedMilliseconds)
            if ($remainingDeadlineMilliseconds -gt 0) { [void]$process.WaitForExit($remainingDeadlineMilliseconds) }
        } catch {
            # The process is already being stopped; do not expose the native exception.
        }
        $process.Dispose()
        throw 'Could not close stdin for the pinned Label Studio image import tool; details were suppressed.'
    }
    try {
        $stdoutBuffer = [char[]]::new($readChunkCharacters)
        $stderrBuffer = [char[]]::new($readChunkCharacters)
        $stdoutBuilder = [System.Text.StringBuilder]::new($maximumCapturedCharactersPerStream)
        $stderrBuilder = [System.Text.StringBuilder]::new($maximumCapturedCharactersPerStream)
        $stdoutTask = $null
        $stderrTask = $null
        $failureCategory = $null
        $failureStream = $null
        try {
            $stdoutTask = $process.StandardOutput.ReadAsync($stdoutBuffer, 0, $readChunkCharacters)
            $stderrTask = $process.StandardError.ReadAsync($stderrBuffer, 0, $readChunkCharacters)
        } catch {
            $failureCategory = 'output-read-error'
            $failureStream = if ($null -eq $stdoutTask) { 'stdout' } else { 'stderr' }
        }

        # The cap counts UTF-16 characters; bounded reads and one-character overflow probes avoid line-sized allocations.
        while ($null -eq $failureCategory) {
            $remainingWorkMilliseconds = $workDeadlineMilliseconds - [int]$stopwatch.ElapsedMilliseconds
            if ($remainingWorkMilliseconds -le 0) {
                $failureCategory = 'timeout'
                break
            }

            $waitTasks = [System.Collections.Generic.List[System.Threading.Tasks.Task]]::new()
            $waitStreams = [System.Collections.Generic.List[string]]::new()
            if ($null -ne $stdoutTask) {
                $waitTasks.Add([System.Threading.Tasks.Task]$stdoutTask)
                $waitStreams.Add('stdout')
            }
            if ($null -ne $stderrTask) {
                $waitTasks.Add([System.Threading.Tasks.Task]$stderrTask)
                $waitStreams.Add('stderr')
            }

            if ($waitTasks.Count -eq 0) {
                [void]$process.WaitForExit([Math]::Min(100, $remainingWorkMilliseconds))
            } else {
                $completedIndex = [System.Threading.Tasks.Task]::WaitAny($waitTasks.ToArray(), [Math]::Min(100, $remainingWorkMilliseconds))
                if ($completedIndex -ge 0) {
                    $streamName = $waitStreams[$completedIndex]
                    $completedTask = $waitTasks[$completedIndex]
                    try {
                        $charactersRead = [int]$completedTask.GetAwaiter().GetResult()
                    } catch {
                        $failureCategory = 'output-read-error'
                        $failureStream = $streamName
                        break
                    }

                    if ($streamName -ceq 'stdout') {
                        if ($charactersRead -eq 0) {
                            $stdoutTask = $null
                        } elseif ($stdoutBuilder.Length + $charactersRead -gt $maximumCapturedCharactersPerStream) {
                            $failureCategory = 'output-limit'
                            $failureStream = 'stdout'
                            break
                        } else {
                            [void]$stdoutBuilder.Append($stdoutBuffer, 0, $charactersRead)
                            $nextReadSize = [Math]::Min($readChunkCharacters, $maximumCapturedCharactersPerStream - $stdoutBuilder.Length + 1)
                            try {
                                $stdoutTask = $process.StandardOutput.ReadAsync($stdoutBuffer, 0, $nextReadSize)
                            } catch {
                                $failureCategory = 'output-read-error'
                                $failureStream = 'stdout'
                                break
                            }
                        }
                    } else {
                        if ($charactersRead -eq 0) {
                            $stderrTask = $null
                        } elseif ($stderrBuilder.Length + $charactersRead -gt $maximumCapturedCharactersPerStream) {
                            $failureCategory = 'output-limit'
                            $failureStream = 'stderr'
                            break
                        } else {
                            [void]$stderrBuilder.Append($stderrBuffer, 0, $charactersRead)
                            $nextReadSize = [Math]::Min($readChunkCharacters, $maximumCapturedCharactersPerStream - $stderrBuilder.Length + 1)
                            try {
                                $stderrTask = $process.StandardError.ReadAsync($stderrBuffer, 0, $nextReadSize)
                            } catch {
                                $failureCategory = 'output-read-error'
                                $failureStream = 'stderr'
                                break
                            }
                        }
                    }
                }
            }

            if ($process.HasExited -and $null -eq $stdoutTask -and $null -eq $stderrTask) { break }
        }

        if ($null -ne $failureCategory) {
            try {
                if (-not $process.HasExited) { $process.Kill($true) }
                $cleanupDeadlineMilliseconds = [Math]::Min($timeoutMilliseconds, [int]$stopwatch.ElapsedMilliseconds + $terminationReserveMilliseconds)
                try {
                    $process.StandardOutput.Close()
                } catch {
                    # Closing a completed or failed pipe can report an I/O error.
                }
                try { $process.StandardError.Close() } catch {
                    # Closing a completed or failed pipe can report an I/O error.
                }
                $pendingReadTasks = [System.Collections.Generic.List[System.Threading.Tasks.Task]]::new()
                if ($null -ne $stdoutTask) { $pendingReadTasks.Add([System.Threading.Tasks.Task]$stdoutTask) }
                if ($null -ne $stderrTask) { $pendingReadTasks.Add([System.Threading.Tasks.Task]$stderrTask) }
                $remainingDeadlineMilliseconds = [Math]::Max(0, $cleanupDeadlineMilliseconds - [int]$stopwatch.ElapsedMilliseconds)
                if ($pendingReadTasks.Count -gt 0 -and $remainingDeadlineMilliseconds -gt 0) {
                    try { [void][System.Threading.Tasks.Task]::WaitAll($pendingReadTasks.ToArray(), $remainingDeadlineMilliseconds) } catch {
                        # Canceled pipe reads complete faulted after their streams are closed.
                    }
                }
                $remainingDeadlineMilliseconds = [Math]::Max(0, $cleanupDeadlineMilliseconds - [int]$stopwatch.ElapsedMilliseconds)
                if ($remainingDeadlineMilliseconds -gt 0) { [void]$process.WaitForExit($remainingDeadlineMilliseconds) }
                if (-not $process.HasExited -or @($pendingReadTasks | Where-Object { -not $_.IsCompleted }).Count -gt 0) {
                    throw 'child-cleanup-timeout'
                }
            } catch {
                throw 'The Label Studio image import tool was stopped; child cleanup failed and details were suppressed.'
            }
            if ($failureCategory -ceq 'timeout') {
                $failureSummary = [pscustomobject]@{ category = 'timeout'; statusCode = $null; endpointHostnames = @() }
                throw "The Label Studio image import tool exceeded its deadline; safe summary: $(ConvertTo-Json -InputObject $failureSummary -Compress -Depth 4)"
            }
            if ($failureCategory -ceq 'output-limit') {
                $failureSummary = [pscustomobject]@{ category = 'output-limit'; stream = $failureStream }
                throw "The Label Studio image import tool exceeded its bounded $failureStream output; safe summary: $(ConvertTo-Json -InputObject $failureSummary -Compress -Depth 4)"
            }
            $failureSummary = [pscustomobject]@{ category = 'output-read-error'; stream = $failureStream }
            throw "The Label Studio image import tool output could not be read; safe summary: $(ConvertTo-Json -InputObject $failureSummary -Compress -Depth 4)"
        }

        $outputLines = @($stdoutBuilder.ToString() -split "`r?`n" | Where-Object { $_.Length -gt 0 })
        if ($process.ExitCode -ne 0) {
            $diagnosticLines = @($stderrBuilder.ToString() -split "`r?`n" | Where-Object { $_.Length -gt 0 }) + $outputLines
            $failureSummary = Get-LabelStudioDockerPullFailureSummary -NativeOutput $diagnosticLines
            $summaryJson = ConvertTo-Json -InputObject $failureSummary -Compress -Depth 4
            throw "The Label Studio image import tool failed with exit code $($process.ExitCode); safe summary: $summaryJson"
        }
        return [pscustomobject]@{ ExitCode = $process.ExitCode; Output = $outputLines }
    } finally {
        $process.Dispose()
    }
}

function Receive-LabelStudioCraneArchive {
    param(
        [Parameter(Mandatory = $true)][object]$Tool,
        [Parameter(Mandatory = $true)][string]$ArchivePath,
        [Parameter(Mandatory = $true)][string]$CacheRoot
    )

    if ([System.IO.File]::Exists($ArchivePath)) { return }
    $temporaryPath = Join-Path $CacheRoot ('.crane-download-' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        Invoke-WebRequest -Uri $Tool.archiveUrl -OutFile $temporaryPath -MaximumRedirection 5 -TimeoutSec 1800 -ErrorAction Stop | Out-Null
    } catch {
        $failureSummary = Get-LabelStudioDockerPullFailureSummary -NativeOutput @($_.Exception.Message)
        $summaryJson = ConvertTo-Json -InputObject $failureSummary -Compress -Depth 4
        throw "The pinned crane release download failed; safe summary: $summaryJson"
    }
    if (-not [System.IO.File]::Exists($temporaryPath)) { throw 'The pinned crane release download produced no archive.' }
    $downloadHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $temporaryPath).Hash.ToLowerInvariant()
    if ($downloadHash -cne $Tool.archiveSha256) { throw 'The downloaded crane archive checksum did not match the lock.' }
    if ([System.IO.File]::Exists($ArchivePath) -or [System.IO.Directory]::Exists($ArchivePath)) {
        throw 'The pinned crane cache archive path was claimed during download.'
    }
    [System.IO.File]::Move($temporaryPath, $ArchivePath)
}

function Assert-LabelStudioCraneArchiveEntries {
    param([Parameter(Mandatory = $true)][string[]]$Entries)

    $allowed = @('crane.exe', 'gcrane.exe', 'krane.exe', 'README.md', 'LICENSE')
    $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    foreach ($entryLine in $Entries) {
        $entry = [string]$entryLine
        if ([string]::IsNullOrWhiteSpace($entry)) { continue }
        if ([System.IO.Path]::IsPathRooted($entry) -or $entry.Contains('/') -or $entry.Contains('\') -or
            $entry.Contains(':') -or $entry -in @('.', '..') -or $entry -notin $allowed -or -not $seen.Add($entry)) {
            throw 'The crane release archive contains an unexpected path or member.'
        }
    }
    foreach ($required in @('crane.exe', 'README.md', 'LICENSE')) {
        if (-not $seen.Contains($required)) { throw 'The crane release archive is missing a required pinned member.' }
    }
}

function Get-LabelStudioCraneBinary {
    param(
        [Parameter(Mandatory = $true)][object]$Tool,
        [Parameter(Mandatory = $true)][string]$CacheRoot,
        [Parameter(Mandatory = $true)][string]$CraneDirectory
    )

    if (-not [System.IO.Path]::IsPathRooted($CacheRoot) -or -not [System.IO.Path]::IsPathRooted($CraneDirectory)) {
        throw 'The crane cache paths must be absolute.'
    }
    $cacheRootFull = [System.IO.Path]::GetFullPath($CacheRoot)
    $craneDirectoryFull = [System.IO.Path]::GetFullPath($CraneDirectory)
    $cachePrefix = $cacheRootFull.TrimEnd([char[]]@('\', '/')) + [System.IO.Path]::DirectorySeparatorChar
    if (-not $craneDirectoryFull.StartsWith($cachePrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'The crane executable must be extracted under the fixed external cache.'
    }
    Assert-LabelStudioPathHasNoReparsePoint -Path $cacheRootFull
    [System.IO.Directory]::CreateDirectory($cacheRootFull) | Out-Null
    Assert-LabelStudioPathHasNoReparsePoint -Path $cacheRootFull
    if ([System.IO.Directory]::Exists($craneDirectoryFull) -or [System.IO.File]::Exists($craneDirectoryFull)) {
        throw 'The unique crane extraction path already exists.'
    }

    $archiveName = if (-not [string]::IsNullOrWhiteSpace([string]$Tool.archiveFileName)) {
        [string]$Tool.archiveFileName
    } else {
        [System.IO.Path]::GetFileName(([uri]$Tool.archiveUrl).AbsolutePath)
    }
    if ($archiveName -cnotmatch '^go-containerregistry_Windows_x86_64\.tar\.gz$') {
        throw 'The crane release archive name does not match the supported Windows x86_64 asset.'
    }
    $archivePath = Join-Path $cacheRootFull $archiveName
    Receive-LabelStudioCraneArchive -Tool $Tool -ArchivePath $archivePath -CacheRoot $cacheRootFull
    $archiveHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $archivePath).Hash.ToLowerInvariant()
    if ($archiveHash -cne $Tool.archiveSha256) { throw 'The cached crane archive checksum did not match the lock.' }

    $emptyEnvironment = [System.Collections.Generic.Dictionary[string, string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    $listing = Invoke-LabelStudioBoundedProcess -ExecutablePath 'tar.exe' -Arguments @('-tzf', $archivePath) -Environment $emptyEnvironment -TimeoutSeconds 120
    Assert-LabelStudioCraneArchiveEntries -Entries $listing.Output
    Assert-LabelStudioPathHasNoReparsePoint -Path $craneDirectoryFull
    [System.IO.Directory]::CreateDirectory($craneDirectoryFull) | Out-Null
    $extract = Invoke-LabelStudioBoundedProcess -ExecutablePath 'tar.exe' -Arguments @('-xzf', $archivePath, '-C', $craneDirectoryFull, '--', 'crane.exe', 'LICENSE') -Environment $emptyEnvironment -TimeoutSeconds 120
    $cranePath = Join-Path $craneDirectoryFull 'crane.exe'
    $licensePath = Join-Path $craneDirectoryFull 'LICENSE'
    if (-not [System.IO.File]::Exists($cranePath) -or -not [System.IO.File]::Exists($licensePath)) {
        throw 'The verified crane executable or license was not extracted.'
    }
    Assert-LabelStudioPathHasNoReparsePoint -Path $cranePath
    Assert-LabelStudioPathHasNoReparsePoint -Path $licensePath
    return [pscustomobject]@{ Path = $cranePath; LicensePath = $licensePath; ArchivePath = $archivePath }
}

function Assert-LabelStudioOciBlob {
    param(
        [Parameter(Mandatory = $true)][string]$LayoutDirectory,
        [Parameter(Mandatory = $true)][string]$Digest,
        [Parameter(Mandatory = $true)][long]$Size
    )

    if ($Digest -cnotmatch '^sha256:[0-9a-f]{64}$' -or $Size -lt 1) { throw 'The OCI layout contains an invalid blob descriptor.' }
    $layoutFull = [System.IO.Path]::GetFullPath($LayoutDirectory)
    $blobRoot = Join-Path $layoutFull 'blobs\sha256'
    $blobPath = [System.IO.Path]::GetFullPath((Join-Path $blobRoot $Digest.Substring(7)))
    $rootPrefix = $layoutFull.TrimEnd([char[]]@('\', '/')) + [System.IO.Path]::DirectorySeparatorChar
    if (-not $blobPath.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'An OCI blob descriptor escapes its layout directory.'
    }
    if (-not [System.IO.File]::Exists($blobPath)) { throw 'An OCI referenced blob is missing.' }
    Assert-LabelStudioPathHasNoReparsePoint -Path $blobPath
    $blob = Get-Item -LiteralPath $blobPath -Force
    if ($blob.Length -ne $Size) { throw 'An OCI blob size does not match its descriptor.' }
    $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $blobPath).Hash.ToLowerInvariant()
    if ($hash -cne $Digest.Substring(7)) { throw 'An OCI blob digest does not match its descriptor.' }
}

function Get-LabelStudioOciDescriptorSize {
    param([Parameter(Mandatory = $true)][object]$Descriptor)

    $sizeProperty = $Descriptor.PSObject.Properties['size']
    if ($null -eq $sizeProperty -or
        ($sizeProperty.Value -isnot [long] -and $sizeProperty.Value -isnot [int]) -or
        [long]$sizeProperty.Value -lt 1) {
        throw 'An OCI descriptor contains an invalid size.'
    }
    return [long]$sizeProperty.Value
}

function Assert-LabelStudioOciLayout {
    param(
        [Parameter(Mandatory = $true)][string]$LayoutDirectory,
        [Parameter(Mandatory = $true)][string]$SourceReference,
        [Parameter(Mandatory = $true)][object]$Lock
    )

    $expectedReference = "$($Lock.image.repository)@$($Lock.image.linuxAmd64Digest)"
    if ($SourceReference -cne $expectedReference) { throw 'The OCI source reference does not match the locked qualified child digest.' }
    $layoutFull = [System.IO.Path]::GetFullPath($LayoutDirectory)
    if (-not [System.IO.Directory]::Exists($layoutFull)) { throw 'The OCI layout directory is missing.' }
    Assert-LabelStudioPathHasNoReparsePoint -Path $layoutFull

    $hasLayoutMarker = $false
    $hasIndex = $false
    $actualBlobNames = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    $expectedDirectories = @('blobs', 'blobs\sha256')
    foreach ($item in @(Get-ChildItem -LiteralPath $layoutFull -Force -Recurse -ErrorAction Stop)) {
        if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'The OCI layout contains a reparse point.' }
        $relative = [System.IO.Path]::GetRelativePath($layoutFull, $item.FullName).Replace('/', '\')
        $fullItemPath = [System.IO.Path]::GetFullPath($item.FullName)
        $rootPrefix = $layoutFull.TrimEnd([char[]]@('\', '/')) + [System.IO.Path]::DirectorySeparatorChar
        if (-not $fullItemPath.StartsWith($rootPrefix, [System.StringComparison]::OrdinalIgnoreCase)) { throw 'The OCI layout contains a path outside its root.' }
        if ($item.PSIsContainer) {
            if ($relative -cnotin $expectedDirectories) { throw 'The OCI layout contains an unexpected directory.' }
            continue
        }
        if ($relative -ceq 'oci-layout') { $hasLayoutMarker = $true; continue }
        if ($relative -ceq 'index.json') { $hasIndex = $true; continue }
        if ($relative -cmatch '^blobs\\sha256\\(?<hex>[0-9a-f]{64})$') {
            [void]$actualBlobNames.Add($Matches.hex)
            continue
        }
        throw 'The OCI layout contains an unexpected file or blob path.'
    }
    if (-not $hasLayoutMarker -or -not $hasIndex) { throw 'The OCI layout marker or index file is missing.' }

    try {
        $layoutMarker = Get-Content -LiteralPath (Join-Path $layoutFull 'oci-layout') -Raw | ConvertFrom-Json -ErrorAction Stop
        $index = Get-Content -LiteralPath (Join-Path $layoutFull 'index.json') -Raw | ConvertFrom-Json -ErrorAction Stop
    } catch {
        throw 'The OCI layout marker or index JSON is invalid.'
    }
    if ($layoutMarker.imageLayoutVersion -cne '1.0.0' -or $index.schemaVersion -ne 2) { throw 'The OCI layout or index version is unsupported.' }
    $descriptors = @($index.manifests)
    if ($descriptors.Count -ne 1) { throw 'The OCI layout must contain exactly one platform-specific image manifest.' }
    $descriptor = $descriptors[0]
    if ($descriptor.digest -cne $Lock.image.linuxAmd64Digest) { throw 'The OCI manifest digest does not match the locked linux/amd64 child.' }
    if ($descriptor.mediaType -cnotin @('application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json')) {
        throw 'The OCI layout manifest media type is unsupported.'
    }
    $referenceAnnotation = $descriptor.annotations.PSObject.Properties['org.opencontainers.image.ref.name']
    if ($null -eq $referenceAnnotation -or $referenceAnnotation.Value -cne $expectedReference) {
        throw 'The OCI layout source reference annotation does not match the locked qualified child digest.'
    }

    Assert-LabelStudioOciBlob -LayoutDirectory $layoutFull -Digest $descriptor.digest -Size (Get-LabelStudioOciDescriptorSize -Descriptor $descriptor)
    $manifestPath = Join-Path (Join-Path $layoutFull 'blobs\sha256') $descriptor.digest.Substring(7)
    try {
        $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json -ErrorAction Stop
    } catch {
        throw 'The locked OCI image manifest JSON is invalid.'
    }
    if ($manifest.schemaVersion -ne 2 -or $manifest.mediaType -cne $descriptor.mediaType -or $null -eq $manifest.config) {
        throw 'The OCI image manifest shape does not match its descriptor.'
    }
    if ($manifest.config.mediaType -cnotin @('application/vnd.oci.image.config.v1+json', 'application/vnd.docker.container.image.v1+json')) {
        throw 'The OCI image config media type is unsupported.'
    }
    $layers = @($manifest.layers)
    if ($layers.Count -eq 0) { throw 'The OCI image manifest has no layers.' }

    $referencedBlobNames = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::Ordinal)
    [void]$referencedBlobNames.Add($descriptor.digest.Substring(7))
    foreach ($blobDescriptor in @($manifest.config) + $layers) {
        Assert-LabelStudioOciBlob -LayoutDirectory $layoutFull -Digest ([string]$blobDescriptor.digest) -Size (Get-LabelStudioOciDescriptorSize -Descriptor $blobDescriptor)
        [void]$referencedBlobNames.Add(([string]$blobDescriptor.digest).Substring(7))
    }
    if ($actualBlobNames.Count -ne $referencedBlobNames.Count) { throw 'The OCI layout contains unreferenced or missing blobs.' }
    foreach ($blobName in $actualBlobNames) {
        if (-not $referencedBlobNames.Contains($blobName)) { throw 'The OCI layout contains an unreferenced blob.' }
    }

    $configPath = Join-Path (Join-Path $layoutFull 'blobs\sha256') $manifest.config.digest.Substring(7)
    try {
        $imageConfig = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json -ErrorAction Stop
    } catch {
        throw 'The OCI image config JSON is invalid.'
    }
    if ($imageConfig.os -cne 'linux' -or $imageConfig.architecture -cne 'amd64') {
        throw 'The OCI image config is not linux/amd64.'
    }
    return [pscustomobject]@{ ManifestDigest = [string]$descriptor.digest; Platform = 'linux/amd64'; SourceReference = $expectedReference }
}

function New-LabelStudioOciArchive {
    param([Parameter(Mandatory = $true)][object]$Paths)

    if ([System.IO.File]::Exists($Paths.ArchivePath) -or [System.IO.Directory]::Exists($Paths.ArchivePath)) {
        throw 'The unique Label Studio OCI archive path already exists.'
    }
    $environment = [System.Collections.Generic.Dictionary[string, string]]::new([System.StringComparer]::OrdinalIgnoreCase)
    [void](Invoke-LabelStudioBoundedProcess -ExecutablePath 'tar.exe' -Arguments @('-cf', $Paths.ArchivePath, '-C', $Paths.LayoutDirectory, '.') -Environment $environment -TimeoutSeconds 600)
    if (-not [System.IO.File]::Exists($Paths.ArchivePath) -or (Get-Item -LiteralPath $Paths.ArchivePath).Length -lt 1) {
        throw 'The verified OCI layout could not be archived for Docker load.'
    }
    Assert-LabelStudioPathHasNoReparsePoint -Path $Paths.ArchivePath
}

function Import-LabelStudioImage {
    param(
        [Parameter(Mandatory = $true)][object]$Session,
        [Parameter(Mandatory = $true)][object]$Lock
    )

    $paths = Get-LabelStudioImageImportPaths -Lock $Lock
    $tool = Get-LabelStudioCraneBinary -Tool $Lock.imageImportTool -CacheRoot $paths.CacheRoot -CraneDirectory $paths.CraneDirectory
    $dockerConfigDirectory = New-LabelStudioCraneDockerConfig -Directory $paths.DockerConfigDirectory
    $proxyVariables = Get-LabelStudioSystemProxyVariables
    $environment = New-LabelStudioCraneProcessEnvironment -DockerConfigDirectory $dockerConfigDirectory -ProxyVariables $proxyVariables
    $versionResult = Invoke-LabelStudioBoundedProcess -ExecutablePath $tool.Path -Arguments @('version') -Environment $environment -TimeoutSeconds 60
    if (($versionResult.Output -join '').Trim() -cne $Lock.imageImportTool.version) { throw 'The extracted crane executable version did not match the lock.' }

    $sourceReference = "$($Lock.image.repository)@$($Lock.image.linuxAmd64Digest)"
    $craneArguments = @('pull', '--format=oci', '--annotate-ref', "--platform=$($Lock.image.platform)", $sourceReference, $paths.LayoutDirectory)
    [void](Invoke-LabelStudioBoundedProcess -ExecutablePath $tool.Path -Arguments $craneArguments -Environment $environment -TimeoutSeconds 1800)
    [void](Assert-LabelStudioOciLayout -LayoutDirectory $paths.LayoutDirectory -SourceReference $sourceReference -Lock $Lock)
    New-LabelStudioOciArchive -Paths $paths
    [void](Invoke-LabelStudioDocker -Session $Session -DockerArguments @('load', '--input', $paths.ArchivePath))

    $image = Get-LabelStudioDockerObject -Session $Session -Kind image -Name $Lock.image.reference
    Assert-LabelStudioImagePolicy -ImageInfo $image -Lock $Lock
    Write-Output "Imported and verified $($Lock.image.reference)."
}
