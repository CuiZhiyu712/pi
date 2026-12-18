#requires -Version 7.0
# Starts, stops, or inspects only the locked personal-agent Label Studio service.
[CmdletBinding()]
param(
    [ValidateSet('config', 'status', 'pull', 'import', 'start-local', 'stop')]
    [string]$Action = 'status'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
. (Join-Path $PSScriptRoot 'import-image.ps1')

function Assert-LabelStudioVolumeOwnership {
    param(
        [Parameter(Mandatory = $true)][object]$Volume,
        [object]$Lock = (Get-LabelStudioLock -Path (Join-Path $PSScriptRoot 'upstream.lock.json')),
        [string]$BootstrapId
    )

    if ($Volume.Name -cne $Lock.deployment.volume) { throw 'The named Label Studio volume has an unexpected name.' }
    $expected = @{
        'io.personal-agent.platform' = 'label-studio'
        'io.personal-agent.project' = $Lock.deployment.project
        'io.personal-agent.role' = 'data'
    }
    foreach ($key in $expected.Keys) {
        if ((Get-LabelStudioObjectLabel -Labels $Volume.Labels -Name $key) -cne $expected[$key]) {
            throw 'The named Label Studio volume does not carry the expected ownership labels.'
        }
    }
    if (-not [string]::IsNullOrWhiteSpace($BootstrapId) -and
        (Get-LabelStudioObjectLabel -Labels $Volume.Labels -Name 'io.personal-agent.bootstrap-id') -cne $BootstrapId) {
        throw 'The Label Studio volume is not owned by the saved bootstrap state.'
    }
}

function Assert-LabelStudioImagePolicy {
    param(
        [Parameter(Mandatory = $true)][object]$ImageInfo,
        [Parameter(Mandatory = $true)][object]$Lock
    )

    if ($ImageInfo.Os -cne 'linux' -or $ImageInfo.Architecture -cne 'amd64') {
        throw 'The local Label Studio image is not linux/amd64.'
    }
    $expectedRepoDigest = "$($Lock.image.repository)@$($Lock.image.linuxAmd64Digest)"
    $repoDigests = @($ImageInfo.RepoDigests | Where-Object { [string]::Equals([string]$_, $expectedRepoDigest, [System.StringComparison]::Ordinal) })
    if ($repoDigests.Count -eq 0) { throw 'The local Label Studio image does not match the locked amd64 manifest digest.' }
}

function Assert-LabelStudioContainerPolicy {
    param(
        [Parameter(Mandatory = $true)][object]$Container,
        [Parameter(Mandatory = $true)][object]$Lock
    )

    $name = ([string]$Container.Name).TrimStart('/')
    if ($name -cne $Lock.deployment.container) { throw 'The Label Studio container name does not match the locked project.' }
    if ($Container.Config.Image -cne $Lock.image.reference) { throw 'The Label Studio container does not use the locked image reference.' }
    if ($Container.Config.User -cne '1001') { throw 'The Label Studio container does not run as the locked image user.' }
    foreach ($label in @{
        'io.personal-agent.platform' = 'label-studio'
        'io.personal-agent.project' = $Lock.deployment.project
        'io.personal-agent.role' = 'service'
    }.GetEnumerator()) {
        if ((Get-LabelStudioObjectLabel -Labels $Container.Config.Labels -Name $label.Key) -cne $label.Value) {
            throw 'The Label Studio container does not carry the expected ownership labels.'
        }
    }
    if ([string]::IsNullOrWhiteSpace((Get-LabelStudioObjectLabel -Labels $Container.Config.Labels -Name 'io.personal-agent.bootstrap-id'))) {
        throw 'The Label Studio container has no bootstrap ownership marker.'
    }

    $mounts = @($Container.Mounts)
    if ($mounts.Count -ne 1 -or
        $mounts[0].Type -cne 'volume' -or
        $mounts[0].Name -cne $Lock.deployment.volume -or
        $mounts[0].Destination -cne '/label-studio/data' -or
        $mounts[0].RW -ne $true) {
        throw 'The Label Studio container data mount does not match the owned named volume.'
    }
    $bindings = @($Container.HostConfig.PortBindings.PSObject.Properties)
    if ($bindings.Count -ne 1 -or $bindings[0].Name -cne '8080/tcp') {
        throw 'The Label Studio container has an unexpected published port set.'
    }
    $published = @($bindings[0].Value)
    if ($published.Count -ne 1 -or
        $published[0].HostIp -cne $Lock.deployment.hostIp -or
        $published[0].HostPort -cne [string]$Lock.deployment.hostPort) {
        throw 'The Label Studio container host port must bind only to the locked loopback address.'
    }
    if ($Container.HostConfig.RestartPolicy.Name -cne 'unless-stopped' -or
        [long]$Container.HostConfig.Memory -ne [long]$Lock.deployment.memoryBytes -or
        [long]$Container.HostConfig.NanoCpus -ne [long]$Lock.deployment.nanoCpus) {
        throw 'The Label Studio container resource limits or restart policy do not match the lock.'
    }

    $environment = @($Container.Config.Env)
    $environmentNames = @($environment | ForEach-Object { ([string]$_).Split('=', 2)[0] })
    if (@($environmentNames | Where-Object { $_ -in @('LABEL_STUDIO_USERNAME', 'LABEL_STUDIO_PASSWORD', 'LABEL_STUDIO_USER_TOKEN') }).Count -gt 0) {
        throw 'A bootstrap secret is present in the persistent Label Studio service environment.'
    }
    if ($environment -cnotcontains 'LABEL_STUDIO_DISABLE_SIGNUP_WITHOUT_LINK=true' -or
        $environment -cnotcontains 'LABEL_STUDIO_LOG_LEVEL=WARNING') {
        throw 'The Label Studio service environment does not match the locked safe defaults.'
    }
    $healthTest = @($Container.Config.Healthcheck.Test)
    if ($healthTest.Count -ne 2 -or
        $healthTest[0] -cne 'CMD-SHELL' -or
        $healthTest[1] -cne 'curl -fsS http://127.0.0.1:8080/health/ || exit 1') {
        throw 'The Label Studio container health check does not match the locked liveness probe.'
    }
}

function Assert-LabelStudioHostPortAvailable {
    param([Parameter(Mandatory = $true)][object]$Lock)

    try {
        $listeners = @(Get-NetTCPConnection -State Listen -LocalPort $Lock.deployment.hostPort -ErrorAction SilentlyContinue)
    } catch {
        throw 'Could not verify whether the Label Studio host port is available.'
    }
    if ($listeners.Count -gt 0) { throw "Host port $($Lock.deployment.hostPort) is already in use; no other process was stopped." }
}

function Get-LabelStudioBootstrapState {
    param(
        [Parameter(Mandatory = $true)][object]$Paths,
        [switch]$Required
    )

    $state = Read-LabelStudioPrivateJson -Path $Paths.State
    if ($null -eq $state) {
        if ($Required) { throw 'Run bootstrap.ps1 init-account before starting Label Studio.' }
        return $null
    }
    if ($state.schemaVersion -ne 1 -or
        $state.project -cne 'personal-agent-label-studio' -or
        $state.volume -cne 'personal-agent-label-studio_data' -or
        $state.serviceUrl -cne $Paths.ServiceUrl -or
        $state.accountFile -cne $Paths.Account -or
        $state.patFile -cne $Paths.Pat -or
        [string]::IsNullOrWhiteSpace([string]$state.bootstrapId)) {
        throw 'The Label Studio bootstrap state is invalid.'
    }
    return $state
}

function New-LabelStudioOwnedVolume {
    param(
        [Parameter(Mandatory = $true)][object]$Session,
        [Parameter(Mandatory = $true)][object]$Lock,
        [Parameter(Mandatory = $true)][string]$BootstrapId
    )

    $existing = Get-LabelStudioDockerObject -Session $Session -Kind volume -Name $Lock.deployment.volume -Optional
    if ($null -eq $existing) {
        $createArguments = @(
            'volume', 'create',
            '--label', 'io.personal-agent.platform=label-studio',
            '--label', "io.personal-agent.project=$($Lock.deployment.project)",
            '--label', 'io.personal-agent.role=data',
            '--label', "io.personal-agent.bootstrap-id=$BootstrapId",
            $Lock.deployment.volume
        )
        [void](Invoke-LabelStudioDocker -Session $Session -DockerArguments $createArguments)
    }
    $volume = Get-LabelStudioDockerObject -Session $Session -Kind volume -Name $Lock.deployment.volume
    Assert-LabelStudioVolumeOwnership -Volume $volume -Lock $Lock -BootstrapId $BootstrapId
    return $volume
}

function Assert-LabelStudioVolumeIsEmpty {
    param(
        [Parameter(Mandatory = $true)][object]$Session,
        [Parameter(Mandatory = $true)][object]$Lock
    )

    $mount = "type=volume,source=$($Lock.deployment.volume),target=/label-studio/data"
    $arguments = @(
        'run', '--rm', '--pull=never', '--platform', $Lock.image.platform,
        '--network', 'none', '--mount', $mount,
        '--entrypoint', '/usr/bin/find', $Lock.image.reference,
        '/label-studio/data', '-mindepth', '1', '-maxdepth', '1', '-print', '-quit'
    )
    $result = Invoke-LabelStudioDocker -Session $Session -DockerArguments $arguments
    if (-not [string]::IsNullOrWhiteSpace(($result.Output -join '').Trim())) {
        throw 'The Label Studio volume is not empty; refusing to initialize or attach to existing data.'
    }
}

function Wait-LabelStudioHealthy {
    param(
        [Parameter(Mandatory = $true)][object]$Session,
        [Parameter(Mandatory = $true)][object]$Lock
    )

    for ($attempt = 0; $attempt -lt 90; $attempt++) {
        $container = Get-LabelStudioDockerObject -Session $Session -Kind container -Name $Lock.deployment.container
        $status = [string]$container.State.Status
        $health = [string]$container.State.Health.Status
        if ($status -cne 'running') { throw "Label Studio stopped during startup (state '$status')." }
        if ($health -ceq 'healthy') { return }
        if ($health -ceq 'unhealthy') { throw 'Label Studio health check failed; the service was left running for inspection.' }
        Start-Sleep -Seconds 2
    }
    throw 'Label Studio did not pass its health check within 180 seconds; the service was left running.'
}

function Start-LabelStudioLocal {
    param(
        [Parameter(Mandatory = $true)][object]$Session,
        [Parameter(Mandatory = $true)][object]$Lock
    )

    $paths = Get-LabelStudioProfilePaths -Lock $Lock
    $state = Get-LabelStudioBootstrapState -Paths $paths -Required
    if ($state.phase -cnotin @('account-initialized', 'pat-creation-requested', 'pat-created', 'configured')) {
        throw "Label Studio cannot start from bootstrap phase '$($state.phase)'."
    }

    $image = Get-LabelStudioDockerObject -Session $Session -Kind image -Name $Lock.image.reference -Optional
    if ($null -eq $image) { throw 'The exact locked Label Studio image is missing locally; run the separate pull action first.' }
    Assert-LabelStudioImagePolicy -ImageInfo $image -Lock $Lock
    $volume = Get-LabelStudioDockerObject -Session $Session -Kind volume -Name $Lock.deployment.volume
    Assert-LabelStudioVolumeOwnership -Volume $volume -Lock $Lock -BootstrapId $state.bootstrapId
    $container = Get-LabelStudioDockerObject -Session $Session -Kind container -Name $Lock.deployment.container -Optional
    if ($null -ne $container) {
        Assert-LabelStudioContainerPolicy -Container $container -Lock $Lock
        if ((Get-LabelStudioObjectLabel -Labels $container.Config.Labels -Name 'io.personal-agent.bootstrap-id') -cne $state.bootstrapId) {
            throw 'The Label Studio container belongs to a different bootstrap state.'
        }
        if ($container.State.Status -ceq 'running') {
            Wait-LabelStudioHealthy -Session $Session -Lock $Lock
            Write-Output "Label Studio is healthy at http://localhost:$($Lock.deployment.hostPort)."
            return
        }
        if ($container.State.Status -cnotin @('created', 'exited')) {
            throw "The owned Label Studio container has unsupported state '$($container.State.Status)'."
        }
        Assert-LabelStudioHostPortAvailable -Lock $Lock
        [void](Invoke-LabelStudioDocker -Session $Session -DockerArguments @('start', $Lock.deployment.container))
    } else {
        Assert-LabelStudioHostPortAvailable -Lock $Lock
        $mount = "type=volume,source=$($Lock.deployment.volume),target=/label-studio/data"
        $healthCommand = 'curl -fsS http://127.0.0.1:8080/health/ || exit 1'
        $cpuLimit = [string]([double]$Lock.deployment.nanoCpus / 1000000000)
        $memoryLimit = [string]([long]$Lock.deployment.memoryBytes / 1GB) + 'g'
        $createArguments = @(
            'create', '--pull=never', '--platform', $Lock.image.platform,
            '--name', $Lock.deployment.container,
            '--label', 'io.personal-agent.platform=label-studio',
            '--label', "io.personal-agent.project=$($Lock.deployment.project)",
            '--label', 'io.personal-agent.role=service',
            '--label', "io.personal-agent.bootstrap-id=$($state.bootstrapId)",
            '--restart', 'unless-stopped',
            '--publish', "$($Lock.deployment.hostIp):$($Lock.deployment.hostPort):$($Lock.deployment.containerPort)",
            '--mount', $mount,
            '--memory', $memoryLimit,
            '--cpus', $cpuLimit,
            '--env', 'LABEL_STUDIO_DISABLE_SIGNUP_WITHOUT_LINK=true',
            '--env', 'LABEL_STUDIO_LOG_LEVEL=WARNING',
            '--health-cmd', $healthCommand,
            '--health-interval', '30s',
            '--health-timeout', '5s',
            '--health-retries', '3',
            '--health-start-period', '60s',
            $Lock.image.reference
        )
        [void](Invoke-LabelStudioDocker -Session $Session -DockerArguments $createArguments)
        $createdContainer = Get-LabelStudioDockerObject -Session $Session -Kind container -Name $Lock.deployment.container
        Assert-LabelStudioContainerPolicy -Container $createdContainer -Lock $Lock
        if ((Get-LabelStudioObjectLabel -Labels $createdContainer.Config.Labels -Name 'io.personal-agent.bootstrap-id') -cne $state.bootstrapId) {
            throw 'The created Label Studio container has a different bootstrap ownership marker.'
        }
        [void](Invoke-LabelStudioDocker -Session $Session -DockerArguments @('start', $Lock.deployment.container))
    }
    Wait-LabelStudioHealthy -Session $Session -Lock $Lock
    Write-Output "Label Studio is healthy at http://localhost:$($Lock.deployment.hostPort)."
}

function Stop-LabelStudioLocal {
    param(
        [Parameter(Mandatory = $true)][object]$Session,
        [Parameter(Mandatory = $true)][object]$Lock
    )

    $container = Get-LabelStudioDockerObject -Session $Session -Kind container -Name $Lock.deployment.container -Optional
    if ($null -eq $container) {
        Write-Output 'The Label Studio container does not exist.'
        return
    }
    Assert-LabelStudioContainerPolicy -Container $container -Lock $Lock
    $bootstrapId = Get-LabelStudioObjectLabel -Labels $container.Config.Labels -Name 'io.personal-agent.bootstrap-id'
    $volume = Get-LabelStudioDockerObject -Session $Session -Kind volume -Name $Lock.deployment.volume
    Assert-LabelStudioVolumeOwnership -Volume $volume -Lock $Lock -BootstrapId $bootstrapId
    if ($container.State.Status -ceq 'running') {
        [void](Invoke-LabelStudioDocker -Session $Session -DockerArguments @('stop', $Lock.deployment.container))
    } elseif ($container.State.Status -cnotin @('created', 'exited')) {
        throw "The owned Label Studio container has unsupported state '$($container.State.Status)'; it was not changed."
    }
    Write-Output 'Label Studio is stopped. Its named data volume was retained.'
}

function Get-LabelStudioConfigSummary {
    param([Parameter(Mandatory = $true)][object]$Lock)

    return [pscustomobject]@{
        project = $Lock.deployment.project
        image = $Lock.image.reference
        platform = $Lock.image.platform
        hostBinding = "127.0.0.1:$($Lock.deployment.hostPort)->8080/tcp"
        database = 'SQLite'
        volume = $Lock.deployment.volume
        redis = $false
        memoryBytes = $Lock.deployment.memoryBytes
        nanoCpus = $Lock.deployment.nanoCpus
        startLocalPulls = $false
    }
}

function Get-LabelStudioStatusSummary {
    param(
        [Parameter(Mandatory = $true)][object]$Session,
        [Parameter(Mandatory = $true)][object]$Lock
    )

    $container = Get-LabelStudioDockerObject -Session $Session -Kind container -Name $Lock.deployment.container -Optional
    $state = $null
    $ownership = 'absent'
    if ($null -ne $container) {
        try {
            Assert-LabelStudioContainerPolicy -Container $container -Lock $Lock
            $bootstrapId = Get-LabelStudioObjectLabel -Labels $container.Config.Labels -Name 'io.personal-agent.bootstrap-id'
            $volume = Get-LabelStudioDockerObject -Session $Session -Kind volume -Name $Lock.deployment.volume -Optional
            if ($null -eq $volume) { throw 'Owned volume is missing.' }
            Assert-LabelStudioVolumeOwnership -Volume $volume -Lock $Lock -BootstrapId $bootstrapId
            $ownership = 'verified'
            $state = [string]$container.State.Status
            if ($container.State.Health) { $state += '/' + [string]$container.State.Health.Status }
        } catch {
            $ownership = 'name-conflict'
            $state = 'unverified'
        }
    }
    return [pscustomobject]@{
        project = $Lock.deployment.project
        container = $Lock.deployment.container
        ownership = $ownership
        state = $state
        url = "http://127.0.0.1:$($Lock.deployment.hostPort)"
        volume = $Lock.deployment.volume
    }
}

function Invoke-LabelStudioAction {
    param([Parameter(Mandatory = $true)][string]$SelectedAction)

    $lock = Get-LabelStudioLock -Path (Join-Path $PSScriptRoot 'upstream.lock.json')
    if ($SelectedAction -ceq 'config') {
        Get-LabelStudioConfigSummary -Lock $lock | ConvertTo-Json -Depth 5
        return
    }

    $session = New-LabelStudioDockerSession -Lock $lock
    Assert-LabelStudioDockerEngine -Session $session
    switch ($SelectedAction) {
        'status' { Get-LabelStudioStatusSummary -Session $session -Lock $lock | ConvertTo-Json -Depth 5 }
        'pull' {
            [void](Invoke-LabelStudioDocker -Session $session -DockerArguments @('pull', '--platform', $lock.image.platform, $lock.image.reference))
            $image = Get-LabelStudioDockerObject -Session $session -Kind image -Name $lock.image.reference
            Assert-LabelStudioImagePolicy -ImageInfo $image -Lock $lock
            Write-Output "Pulled and verified $($lock.image.reference)."
        }
        'import' { Import-LabelStudioImage -Session $session -Lock $lock }
        'start-local' { Start-LabelStudioLocal -Session $session -Lock $lock }
        'stop' { Stop-LabelStudioLocal -Session $session -Lock $lock }
        default { throw "Unsupported Label Studio action '$SelectedAction'." }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    Invoke-LabelStudioAction -SelectedAction $Action
}
