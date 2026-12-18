# Shared locked Docker and private profile helpers for the Label Studio scripts.

function Assert-LabelStudioLock {
    param([Parameter(Mandatory = $true)][object]$Lock)

    $expectedImageReference = 'registry-1.docker.io/heartexlabs/label-studio:1.23.2@sha256:844f82c5b08de3f77a57c66f480e0036d3c76c6eff53699e8d47686613faa922'
    if ($Lock.schemaVersion -ne 1 -or
        $Lock.upstream -cne 'https://github.com/HumanSignal/label-studio' -or
        $Lock.fork -cne 'https://github.com/CuiZhiyu712/label-studio' -or
        $Lock.release -cne '1.23.2' -or
        $Lock.commit -cne 'df96d79183156e556d91825d15fa7721f1145e1a' -or
        $Lock.licenseSha256 -cne 'ca656b15c1e22468c7798df4356660755fb1ccd12d7ee0bade82bd65e3038e1b' -or
        $Lock.noticeSha256 -cne 'c2878293b2b07a7d4513e6938fd73b0fbe2bb5f441b0dcb4f200f2e8cf87fcf7' -or
        $Lock.licenseHashMethod -cne 'SHA-256 of Git-normalized LF content' -or
        $Lock.image.platform -cne 'linux/amd64' -or
        $Lock.image.repository -cne 'registry-1.docker.io/heartexlabs/label-studio' -or
        $Lock.image.canonicalRepository -cne 'heartexlabs/label-studio' -or
        $Lock.image.tag -cne '1.23.2' -or
        $Lock.image.indexDigest -cne 'sha256:afcc516a22775a39d0d66f4c2ddc95d01be3e3d3862b21fcf4f9de34b4ad4e12' -or
        $Lock.image.linuxAmd64Digest -cne 'sha256:844f82c5b08de3f77a57c66f480e0036d3c76c6eff53699e8d47686613faa922' -or
        $Lock.image.reference -cne $expectedImageReference -or
        $Lock.imageImportTool.name -cne 'Google go-containerregistry crane' -or
        $Lock.imageImportTool.version -cne '0.22.1' -or
        $Lock.imageImportTool.platform -cne 'Windows_x86_64' -or
        $Lock.imageImportTool.archiveFileName -cne 'go-containerregistry_Windows_x86_64.tar.gz' -or
        $Lock.imageImportTool.archiveUrl -cne 'https://github.com/google/go-containerregistry/releases/download/v0.22.1/go-containerregistry_Windows_x86_64.tar.gz' -or
        $Lock.imageImportTool.archiveSha256 -cne '0e073ea8192c3b8442ec8aaf44d53c1050a09084669fae3a6ceb0f2026cf8b21' -or
        $Lock.imageImportTool.license -cne 'Apache-2.0' -or
        $Lock.imageImportTool.source -cne 'https://github.com/google/go-containerregistry/tree/v0.22.1' -or
        $Lock.imageImportTool.licenseUrl -cne 'https://github.com/google/go-containerregistry/blob/v0.22.1/LICENSE' -or
        $Lock.deployment.project -cne 'personal-agent-label-studio' -or
        $Lock.deployment.container -cne 'personal-agent-label-studio' -or
        $Lock.deployment.volume -cne 'personal-agent-label-studio_data' -or
        $Lock.deployment.hostIp -cne '127.0.0.1' -or
        $Lock.deployment.hostPort -ne 8081 -or
        $Lock.deployment.containerPort -ne 8080 -or
        $Lock.deployment.memoryBytes -ne 2147483648 -or
        $Lock.deployment.nanoCpus -ne 2000000000 -or
        $Lock.deployment.profileRelativePath -cne '.personal-agent/agent/platforms/label-studio' -or
        $Lock.docker.endpoint -cne 'npipe:////./pipe/dockerDesktopLinuxEngine' -or
        $Lock.docker.engineIdentity -cne 'Docker Desktop|linux') {
        throw 'Label Studio upstream.lock.json does not match the supported deployment contract.'
    }
}

function Get-LabelStudioLock {
    param([Parameter(Mandatory = $true)][string]$Path)

    try {
        $lock = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json -ErrorAction Stop
    } catch {
        throw 'Label Studio upstream.lock.json is missing or invalid.'
    }
    Assert-LabelStudioLock -Lock $lock
    return $lock
}

function Get-LabelStudioProfilePaths {
    param([Parameter(Mandatory = $true)][object]$Lock)

    if ([string]::IsNullOrWhiteSpace($env:USERPROFILE)) { throw 'USERPROFILE is unavailable.' }
    $agentDirectory = Join-Path $env:USERPROFILE '.personal-agent\agent'
    $platformDirectory = Join-Path $agentDirectory 'platforms'
    $secretDirectory = Join-Path $platformDirectory 'label-studio'
    return [pscustomobject]@{
        AgentDirectory = $agentDirectory
        PlatformDirectory = $platformDirectory
        SecretDirectory = $secretDirectory
        Account = Join-Path $secretDirectory 'account.json'
        Pat = Join-Path $secretDirectory 'pat.txt'
        State = Join-Path $secretDirectory 'bootstrap-state.json'
        BootstrapEnvironment = Join-Path $secretDirectory 'bootstrap.env'
        PlatformsConfig = Join-Path $agentDirectory 'platforms.json'
        ServiceUrl = "http://$($Lock.deployment.hostIp):$($Lock.deployment.hostPort)"
    }
}

function Ensure-LabelStudioProfileDirectories {
    param([Parameter(Mandatory = $true)][object]$Paths)

    [System.IO.Directory]::CreateDirectory($Paths.PlatformDirectory) | Out-Null
    [System.IO.Directory]::CreateDirectory($Paths.SecretDirectory) | Out-Null
    Set-LabelStudioPrivateAcl -Path $Paths.SecretDirectory -Directory
}

function Set-LabelStudioPrivateAcl {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [switch]$Directory
    )

    $accessSection = [System.Security.AccessControl.AccessControlSections]::Access
    if ($Directory) {
        $fileSystemInfo = [System.IO.DirectoryInfo]::new($Path)
        $acl = [System.IO.FileSystemAclExtensions]::GetAccessControl($fileSystemInfo, $accessSection)
    } else {
        $fileSystemInfo = [System.IO.FileInfo]::new($Path)
        $acl = [System.IO.FileSystemAclExtensions]::GetAccessControl($fileSystemInfo, $accessSection)
    }
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($rule in $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
        [void]$acl.RemoveAccessRuleSpecific($rule)
    }
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $system = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    if ($Directory) {
        $inheritance = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    } else {
        $inheritance = [System.Security.AccessControl.InheritanceFlags]::None
    }
    $propagation = [System.Security.AccessControl.PropagationFlags]::None
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    $rights = [System.Security.AccessControl.FileSystemRights]::FullControl
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($currentUser, $rights, $inheritance, $propagation, $allow))
    $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($system, $rights, $inheritance, $propagation, $allow))
    if ($Directory) {
        [System.IO.FileSystemAclExtensions]::SetAccessControl($fileSystemInfo, [System.Security.AccessControl.DirectorySecurity]$acl)
    } else {
        [System.IO.FileSystemAclExtensions]::SetAccessControl($fileSystemInfo, [System.Security.AccessControl.FileSecurity]$acl)
    }
}

function Write-LabelStudioPrivateText {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][AllowEmptyString()][string]$Text
    )

    $directory = Split-Path -Parent $Path
    if (-not [System.IO.Directory]::Exists($directory)) { throw 'The Label Studio profile directory is missing.' }
    $temporaryPath = Join-Path $directory ('.' + [System.IO.Path]::GetFileName($Path) + '.' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [System.IO.File]::WriteAllText($temporaryPath, $Text, [System.Text.UTF8Encoding]::new($false))
        Set-LabelStudioPrivateAcl -Path $temporaryPath
        if ([System.IO.File]::Exists($Path)) {
            Set-LabelStudioPrivateAcl -Path $Path
            [System.IO.File]::Replace($temporaryPath, $Path, [System.Management.Automation.Language.NullString]::Value)
        } else {
            [System.IO.File]::Move($temporaryPath, $Path)
        }
        Set-LabelStudioPrivateAcl -Path $Path
    } finally {
        if ([System.IO.File]::Exists($temporaryPath)) {
            [System.IO.File]::Delete($temporaryPath)
        }
    }
}

function Write-LabelStudioPrivateJson {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][object]$Value
    )

    $json = ConvertTo-Json -InputObject $Value -Depth 20
    Write-LabelStudioPrivateText -Path $Path -Text ($json + "`n")
}

function Read-LabelStudioPrivateJson {
    param([Parameter(Mandatory = $true)][string]$Path)

    if (-not [System.IO.File]::Exists($Path)) { return $null }
    Set-LabelStudioPrivateAcl -Path $Path
    try {
        return Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json -ErrorAction Stop
    } catch {
        throw "Private Label Studio profile file '$([System.IO.Path]::GetFileName($Path))' is invalid."
    }
}

function New-LabelStudioRandomSecret {
    param([int]$ByteCount = 48)

    $bytes = New-Object byte[] $ByteCount
    $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try {
        $generator.GetBytes($bytes)
    } finally {
        $generator.Dispose()
    }
    return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

function New-LabelStudioDockerSession {
    param([Parameter(Mandatory = $true)][object]$Lock)

    $temporaryBase = [System.IO.Path]::GetFullPath([System.IO.Path]::GetTempPath())
    $directoryName = 'personal-agent-label-studio-docker-' + [Guid]::NewGuid().ToString('N')
    $directory = Join-Path $temporaryBase $directoryName
    if ([System.IO.Directory]::Exists($directory) -or [System.IO.File]::Exists($directory)) {
        throw 'The unique Docker config path already exists; retry with a fresh path.'
    }
    return [pscustomobject]@{
        ConfigDirectory = $directory
        Prefix = @('--config', $directory, '--host', $Lock.docker.endpoint)
    }
}

function Get-LabelStudioDockerPullFailureSummary {
    param([AllowEmptyCollection()][string[]]$NativeOutput)

    $diagnosticText = $NativeOutput -join "`n"
    $statusMatch = [regex]::Match($diagnosticText, '(?i)\b(?:HTTP(?:\s+status)?|status\s+code)\s*[:=]?\s*(?<code>[1-5]\d\d)\b')
    if (-not $statusMatch.Success) {
        $statusMatch = [regex]::Match($diagnosticText, '(?i)\b(?<code>[45]\d\d)\s+[A-Za-z]')
    }
    $statusCode = if ($statusMatch.Success) { [int]$statusMatch.Groups['code'].Value } else { $null }

    $category = 'unknown'
    if ($diagnosticText -match '(?i)\bproxy(?:connect)?\b') {
        $category = 'proxy'
    } elseif ($null -ne $statusCode) {
        $category = 'http-status'
    } elseif ($diagnosticText -match '(?i)\b(timeout|timed\s+out|deadline\s+exceeded|context\s+deadline)\b') {
        $category = 'timeout'
    } elseif ($diagnosticText -match '(?i)\b(no\s+such\s+host|could\s+not\s+resolve|failed\s+to\s+resolve|name\s+or\s+service\s+not\s+known|temporary\s+failure\s+in\s+name\s+resolution)\b') {
        $category = 'dns'
    } elseif ($diagnosticText -match '(?i)\b(tls|x509|ssl|certificate|handshake)\b') {
        $category = 'tls'
    } elseif ($diagnosticText -match '(?i)\b(connection\s+refused|connection\s+reset|network\s+is\s+unreachable|no\s+route\s+to\s+host|unexpected\s+EOF|broken\s+pipe|dial\s+tcp|actively\s+refused|connection\s+aborted)\b') {
        $category = 'connection'
    }

    $endpointHostnames = [System.Collections.Generic.List[string]]::new()
    $urlMatches = [regex]::Matches($diagnosticText, '(?i)\bhttps?://[^\s''"<>]+')
    foreach ($urlMatch in $urlMatches) {
        $urlCandidate = $urlMatch.Value.TrimEnd([char[]]@('.', ',', ';', ':', ')', ']', '}'))
        $parsedUri = $null
        if ([System.Uri]::TryCreate($urlCandidate, [System.UriKind]::Absolute, [ref]$parsedUri)) {
            $hostname = $parsedUri.DnsSafeHost.ToLowerInvariant()
            if ($hostname -match '^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$' -and
                -not $endpointHostnames.Contains($hostname)) {
                $endpointHostnames.Add($hostname)
                if ($endpointHostnames.Count -ge 6) { break }
            }
        }
    }

    return [pscustomobject]@{
        category = $category
        statusCode = $statusCode
        endpointHostnames = @($endpointHostnames.ToArray())
    }
}

function Invoke-LabelStudioDocker {
    param(
        [Parameter(Mandatory = $true)][object]$Session,
        [Parameter(Mandatory = $true)][string[]]$DockerArguments,
        [switch]$AllowFailure
    )

    $prefix = @($Session.Prefix)
    $arguments = @($DockerArguments)
    if ($arguments.Count -gt 0 -and $arguments[0] -ceq 'pull') {
        # Reduce Docker diagnostics to fixed fields before returning or throwing; never expose raw text.
        $nativeOutput = & docker @prefix @arguments 2>&1
        $exitCode = $LASTEXITCODE
        if ($exitCode -ne 0 -and -not $AllowFailure) {
            $nativeDiagnostic = @($nativeOutput | ForEach-Object { [string]$_ })
            $failureSummary = Get-LabelStudioDockerPullFailureSummary -NativeOutput $nativeDiagnostic
            $safeSummary = ConvertTo-Json -InputObject $failureSummary -Compress -Depth 4
            throw "Docker 'pull' failed with exit code $exitCode; safe summary: $safeSummary"
        }
        return [pscustomobject]@{ ExitCode = $exitCode; Output = @() }
    }

    $output = & docker @prefix @arguments 2>$null
    $exitCode = $LASTEXITCODE
    $lines = @($output | ForEach-Object { [string]$_ })
    if ($exitCode -ne 0 -and -not $AllowFailure) {
        throw "Docker '$($arguments[0])' failed with exit code $exitCode; output was suppressed."
    }
    return [pscustomobject]@{ ExitCode = $exitCode; Output = $lines }
}

function Assert-LabelStudioDockerEngine {
    param([Parameter(Mandatory = $true)][object]$Session)

    $result = Invoke-LabelStudioDocker -Session $Session -DockerArguments @('info', '--format', '{{.OperatingSystem}}|{{.OSType}}')
    if (($result.Output -join '').Trim() -cne 'Docker Desktop|linux') {
        throw 'The selected Docker endpoint is not the locked Docker Desktop Linux engine.'
    }
}

function Get-LabelStudioDockerObject {
    param(
        [Parameter(Mandatory = $true)][object]$Session,
        [Parameter(Mandatory = $true)][ValidateSet('container', 'image', 'volume')][string]$Kind,
        [Parameter(Mandatory = $true)][string]$Name,
        [switch]$Optional
    )

    $result = Invoke-LabelStudioDocker -Session $Session -DockerArguments @($Kind, 'inspect', $Name) -AllowFailure
    if ($result.ExitCode -ne 0) {
        if ($Optional) { return $null }
        throw "Docker could not inspect the expected $Kind resource; output was suppressed."
    }
    try {
        $records = @(($result.Output -join "`n") | ConvertFrom-Json -ErrorAction Stop)
    } catch {
        throw "Docker returned invalid $Kind inspection data."
    }
    if ($records.Count -ne 1) { throw "Docker returned an unexpected number of $Kind records." }
    return $records[0]
}

function Get-LabelStudioObjectLabel {
    param(
        [Parameter(Mandatory = $true)][object]$Labels,
        [Parameter(Mandatory = $true)][string]$Name
    )

    if ($null -eq $Labels) { return $null }
    if ($Labels -is [System.Collections.IDictionary]) {
        if (-not $Labels.Contains($Name)) { return $null }
        return [string]$Labels[$Name]
    }
    $property = $Labels.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return [string]$property.Value
}

function Assert-LabelStudioBootstrapActionAllowed {
    param(
        [Parameter(Mandatory = $true)][ValidateSet('init-account', 'configure-api')][string]$Action,
        [Parameter(Mandatory = $true)][string]$Phase,
        [Parameter(Mandatory = $true)][bool]$HasTokenFile
    )

    if ($Action -ceq 'init-account') {
        if ($HasTokenFile) {
            throw 'A PAT file already exists; refusing to initialize an account against an existing token state.'
        }
        if ($Phase -cnotin @('new', 'credentials-prepared')) {
            throw "Account initialization cannot run from bootstrap phase '$Phase'; inspect the saved data before recovery."
        }
        return
    }

    if ($Phase -ceq 'account-initialized' -and $HasTokenFile) {
        throw 'An account-initialized state cannot contain a PAT; inspect the saved data before recovery.'
    }
    if ($Phase -ceq 'pat-creation-requested' -and -not $HasTokenFile) {
        throw 'PAT creation outcome is unknown and no local PAT was saved; refusing to issue another POST.'
    }
    if ($Phase -cnotin @('account-initialized', 'pat-creation-requested', 'pat-created', 'configured')) {
        throw "API configuration cannot run from bootstrap phase '$Phase'."
    }
    if ($Phase -cin @('pat-creation-requested', 'pat-created', 'configured') -and -not $HasTokenFile) {
        throw 'The saved bootstrap phase requires the local PAT file, which is missing.'
    }
}
