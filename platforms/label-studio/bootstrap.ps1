#requires -Version 7.0
# Creates the local Label Studio account once, then provisions and verifies its PAT.
[CmdletBinding()]
param(
    [ValidateSet('init-account', 'configure-api')]
    [string]$Action = 'init-account'
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'common.ps1')
$bootstrapAction = $Action
. (Join-Path $PSScriptRoot 'label-studio.ps1')
$Action = $bootstrapAction

function New-LabelStudioBootstrapState {
    param(
        [Parameter(Mandatory = $true)][object]$Paths,
        [Parameter(Mandatory = $true)][object]$Lock,
        [Parameter(Mandatory = $true)][string]$BootstrapId,
        [Parameter(Mandatory = $true)][string]$Phase
    )

    return [ordered]@{
        schemaVersion = 1
        phase = $Phase
        project = $Lock.deployment.project
        volume = $Lock.deployment.volume
        bootstrapId = $BootstrapId
        serviceUrl = $Paths.ServiceUrl
        accountFile = $Paths.Account
        patFile = $Paths.Pat
        updatedAt = [DateTime]::UtcNow.ToString('o')
    }
}

function Set-LabelStudioBootstrapPhase {
    param(
        [Parameter(Mandatory = $true)][object]$State,
        [Parameter(Mandatory = $true)][string]$Phase,
        [Parameter(Mandatory = $true)][string]$Path
    )

    $State.phase = $Phase
    $State.updatedAt = [DateTime]::UtcNow.ToString('o')
    Write-LabelStudioPrivateJson -Path $Path -Value $State
}

function New-LabelStudioAccountSecret {
    param([Parameter(Mandatory = $true)][object]$Lock)

    $emailSuffix = New-LabelStudioRandomSecret -ByteCount 12
    return [ordered]@{
        email = "agent-$emailSuffix@localhost.invalid"
        password = New-LabelStudioRandomSecret -ByteCount 48
        bootstrapToken = New-LabelStudioRandomSecret -ByteCount 48
        labelStudioUserId = $null
        labelStudioActiveOrganizationId = $null
    }
}

function Write-LabelStudioBootstrapEnvironment {
    param(
        [Parameter(Mandatory = $true)][object]$Account,
        [Parameter(Mandatory = $true)][string]$Path
    )

    if ([string]::IsNullOrWhiteSpace([string]$Account.bootstrapToken)) {
        throw 'The saved account secret is missing its bootstrap token.'
    }
    $content = @(
        "LABEL_STUDIO_USERNAME=$($Account.email)"
        "LABEL_STUDIO_PASSWORD=$($Account.password)"
        "LABEL_STUDIO_USER_TOKEN=$($Account.bootstrapToken)"
        ''
    ) -join "`n"
    Write-LabelStudioPrivateText -Path $Path -Text $content
}

function Assert-LabelStudioBootstrapState {
    param(
        [Parameter(Mandatory = $true)][object]$State,
        [Parameter(Mandatory = $true)][object]$Lock,
        [Parameter(Mandatory = $true)][object]$Paths
    )

    if ($State.schemaVersion -ne 1 -or
        $State.project -cne $Lock.deployment.project -or
        $State.volume -cne $Lock.deployment.volume -or
        $State.serviceUrl -cne $Paths.ServiceUrl -or
        $State.accountFile -cne $Paths.Account -or
        $State.patFile -cne $Paths.Pat -or
        [string]::IsNullOrWhiteSpace([string]$State.bootstrapId)) {
        throw 'The Label Studio bootstrap state is invalid.'
    }
}

function Test-LabelStudioPatCreationRequired {
    param(
        [Parameter(Mandatory = $true)][string]$Phase,
        [Parameter(Mandatory = $true)][bool]$HasTokenFile
    )

    return $Phase -ceq 'account-initialized' -and -not $HasTokenFile
}

function Invoke-LabelStudioAccountInitialization {
    param(
        [Parameter(Mandatory = $true)][object]$Session,
        [Parameter(Mandatory = $true)][object]$Lock,
        [Parameter(Mandatory = $true)][object]$Paths
    )

    Ensure-LabelStudioProfileDirectories -Paths $Paths
    $state = Read-LabelStudioPrivateJson -Path $Paths.State
    $phase = if ($null -eq $state) { 'new' } else { [string]$state.phase }
    $hasTokenFile = [System.IO.File]::Exists($Paths.Pat)
    Assert-LabelStudioBootstrapActionAllowed -Action 'init-account' -Phase $phase -HasTokenFile $hasTokenFile

    $container = Get-LabelStudioDockerObject -Session $Session -Kind container -Name $Lock.deployment.container -Optional
    if ($null -ne $container) { throw 'A container already uses the reserved Label Studio name; it was not changed.' }
    $existingVolume = Get-LabelStudioDockerObject -Session $Session -Kind volume -Name $Lock.deployment.volume -Optional
    if ($phase -ceq 'new' -and $null -ne $existingVolume) {
        throw 'The reserved Label Studio volume already exists without matching bootstrap state; refusing to initialize it.'
    }

    $image = Get-LabelStudioDockerObject -Session $Session -Kind image -Name $Lock.image.reference -Optional
    if ($null -eq $image) { throw 'The exact locked Label Studio image is missing locally; run label-studio.ps1 pull first.' }
    Assert-LabelStudioImagePolicy -ImageInfo $image -Lock $Lock

    if ($null -eq $state) {
        if ([System.IO.File]::Exists($Paths.Account) -or [System.IO.File]::Exists($Paths.BootstrapEnvironment) -or $hasTokenFile) {
            throw 'Private bootstrap files exist without matching state; refusing to overwrite or reuse them.'
        }
        $state = New-LabelStudioBootstrapState -Paths $Paths -Lock $Lock -BootstrapId ([Guid]::NewGuid().ToString('N')) -Phase 'credentials-prepared'
        Write-LabelStudioPrivateJson -Path $Paths.State -Value $state
        $account = New-LabelStudioAccountSecret -Lock $Lock
        Write-LabelStudioPrivateJson -Path $Paths.Account -Value $account
    } else {
        Assert-LabelStudioBootstrapState -State $state -Lock $Lock -Paths $Paths
        $account = Read-LabelStudioPrivateJson -Path $Paths.Account
        if ($null -eq $account) {
            $account = New-LabelStudioAccountSecret -Lock $Lock
            Write-LabelStudioPrivateJson -Path $Paths.Account -Value $account
        }
    }

    Write-LabelStudioBootstrapEnvironment -Account $account -Path $Paths.BootstrapEnvironment
    $volume = New-LabelStudioOwnedVolume -Session $Session -Lock $Lock -BootstrapId $state.bootstrapId
    Assert-LabelStudioVolumeIsEmpty -Session $Session -Lock $Lock

    Set-LabelStudioBootstrapPhase -State $state -Phase 'init-requested' -Path $Paths.State
    $mount = "type=volume,source=$($Lock.deployment.volume),target=/label-studio/data"
    $memoryLimit = [string]([long]$Lock.deployment.memoryBytes / 1GB) + 'g'
    $cpuLimit = [string]([double]$Lock.deployment.nanoCpus / 1000000000)
    $arguments = @(
        'run', '--rm', '--pull=never', '--platform', $Lock.image.platform,
        '--network', 'none', '--mount', $mount,
        '--env-file', $Paths.BootstrapEnvironment,
        '--memory', $memoryLimit,
        '--cpus', $cpuLimit,
        $Lock.image.reference,
        'label-studio', 'init', '-q', '--enable-legacy-api-token'
    )
    [void](Invoke-LabelStudioDocker -Session $Session -DockerArguments $arguments)
    Set-LabelStudioBootstrapPhase -State $state -Phase 'account-initialized' -Path $Paths.State
    Write-Output "Label Studio account initialized. GUI credentials are stored in $($Paths.Account); bootstrap.env is retained until API configuration succeeds."
}

function Invoke-LabelStudioApi {
    param(
        [Parameter(Mandatory = $true)][ValidateSet('GET', 'POST')][string]$Method,
        [Parameter(Mandatory = $true)][string]$Path,
        [System.Collections.IDictionary]$Headers,
        [object]$Body
    )

    $handler = [System.Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = [System.Net.Http.HttpClient]::new($handler)
    $client.Timeout = [TimeSpan]::FromSeconds(20)
    $request = [System.Net.Http.HttpRequestMessage]::new([System.Net.Http.HttpMethod]::new($Method), "http://127.0.0.1:8081$Path")
    $response = $null
    try {
        if ($null -ne $Headers) {
            foreach ($headerName in $Headers.Keys) {
                [void]$request.Headers.TryAddWithoutValidation([string]$headerName, [string]$Headers[$headerName])
            }
        }
        if ($null -ne $Body) {
            $json = ConvertTo-Json -InputObject $Body -Depth 8 -Compress
            $request.Content = [System.Net.Http.StringContent]::new($json, [System.Text.Encoding]::UTF8, 'application/json')
        }
        $response = $client.SendAsync($request).GetAwaiter().GetResult()
        $statusCode = [int]$response.StatusCode
        if ($statusCode -lt 200 -or $statusCode -ge 300) {
            throw "Label Studio API request '$Method $Path' failed with HTTP $statusCode; response details were suppressed."
        }
        $responseText = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
        try {
            $parsedBody = ConvertFrom-LabelStudioApiJson -Json $responseText
        } catch {
            throw "Label Studio API request '$Method $Path' returned invalid JSON; response details were suppressed."
        }
        return [pscustomobject]@{ StatusCode = $statusCode; Body = $parsedBody.Value }
    } catch {
        if ($_.Exception.Message.StartsWith('Label Studio API request ', [System.StringComparison]::Ordinal)) { throw }
        throw "Label Studio API request '$Method $Path' could not be completed; connection details were suppressed."
    } finally {
        if ($null -ne $response) { $response.Dispose() }
        $request.Dispose()
        $client.Dispose()
        $handler.Dispose()
    }
}

function ConvertFrom-LabelStudioApiJson {
    param([Parameter(Mandatory = $true)][string]$Json)

    try {
        $value = ConvertFrom-Json -InputObject $Json -NoEnumerate -ErrorAction Stop
    } catch {
        throw 'Label Studio API response was not valid JSON.'
    }
    return [pscustomobject]@{ Value = $value }
}

function Assert-LabelStudioApiHealth {
    $health = Invoke-LabelStudioApi -Method 'GET' -Path '/health/'
    if ($health.StatusCode -ne 200 -or $health.Body.status -cne 'UP') {
        throw 'The Label Studio service did not return the expected health response.'
    }
}

function Assert-LabelStudioServiceOwnership {
    param(
        [Parameter(Mandatory = $true)][object]$Session,
        [Parameter(Mandatory = $true)][object]$Lock,
        [Parameter(Mandatory = $true)][object]$State
    )

    $container = Get-LabelStudioDockerObject -Session $Session -Kind container -Name $Lock.deployment.container -Optional
    if ($null -eq $container) { throw 'Start the owned Label Studio container before configuring its API.' }
    Assert-LabelStudioContainerPolicy -Container $container -Lock $Lock
    if ($container.State.Status -cne 'running' -or $container.State.Health.Status -cne 'healthy') {
        throw 'The owned Label Studio container is not healthy; start it and wait for health before API setup.'
    }
    $containerBootstrapId = Get-LabelStudioObjectLabel -Labels $container.Config.Labels -Name 'io.personal-agent.bootstrap-id'
    if ($containerBootstrapId -cne $State.bootstrapId) { throw 'The running Label Studio container belongs to another bootstrap state.' }
    $volume = Get-LabelStudioDockerObject -Session $Session -Kind volume -Name $Lock.deployment.volume
    Assert-LabelStudioVolumeOwnership -Volume $volume -Lock $Lock -BootstrapId $State.bootstrapId
}

function Get-LabelStudioApiToken {
    param([Parameter(Mandatory = $true)][object]$Paths)

    if (-not [System.IO.File]::Exists($Paths.Pat)) { return $null }
    Set-LabelStudioPrivateAcl -Path $Paths.Pat
    try {
        $token = [System.IO.File]::ReadAllText($Paths.Pat).Trim()
    } catch {
        throw 'Could not read the Label Studio PAT file.'
    }
    if ([string]::IsNullOrWhiteSpace($token)) { throw 'The Label Studio PAT file is empty.' }
    return $token
}

function ConvertTo-LabelStudioPositiveIdentityId {
    param(
        [Parameter(Mandatory = $true)][object]$Value,
        [Parameter(Mandatory = $true)][string]$FieldName
    )

    if (($Value -isnot [int] -and $Value -isnot [long]) -or [long]$Value -lt 1) {
        throw "Label Studio whoami returned an invalid $FieldName."
    }
    return [long]$Value
}

function Assert-LabelStudioWhoAmIIdentity {
    param(
        [Parameter(Mandatory = $true)][object]$Response,
        [Parameter(Mandatory = $true)][object]$Account,
        [Parameter(Mandatory = $true)][object]$Paths
    )

    if ($Response.StatusCode -ne 200 -or $Response.Body -isnot [pscustomobject]) {
        throw 'The Label Studio API identity response is invalid.'
    }
    $identityEmail = $Response.Body.PSObject.Properties['email']
    $accountEmail = $Account.PSObject.Properties['email']
    $identityUserId = $Response.Body.PSObject.Properties['id']
    $identityOrganizationId = $Response.Body.PSObject.Properties['active_organization']
    if ($null -eq $identityEmail -or
        $identityEmail.Value -isnot [string] -or
        $null -eq $accountEmail -or
        $accountEmail.Value -isnot [string] -or
        -not [string]::Equals($identityEmail.Value, $accountEmail.Value, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw 'The Label Studio API identity does not match the saved local account.'
    }
    if ($null -eq $identityUserId -or $null -eq $identityOrganizationId) {
        throw 'The Label Studio API identity omitted its user or active organization ID.'
    }

    $userId = ConvertTo-LabelStudioPositiveIdentityId -Value $identityUserId.Value -FieldName 'user ID'
    $organizationId = ConvertTo-LabelStudioPositiveIdentityId -Value $identityOrganizationId.Value -FieldName 'active organization ID'
    $savedUserId = $Account.PSObject.Properties['labelStudioUserId']
    $savedOrganizationId = $Account.PSObject.Properties['labelStudioActiveOrganizationId']
    $hasUserId = $null -ne $savedUserId -and $null -ne $savedUserId.Value
    $hasOrganizationId = $null -ne $savedOrganizationId -and $null -ne $savedOrganizationId.Value
    if ($hasUserId -xor $hasOrganizationId) {
        throw 'The saved Label Studio account identity binding is incomplete.'
    }
    if ($hasUserId) {
        $boundUserId = ConvertTo-LabelStudioPositiveIdentityId -Value $savedUserId.Value -FieldName 'saved user ID'
        $boundOrganizationId = ConvertTo-LabelStudioPositiveIdentityId -Value $savedOrganizationId.Value -FieldName 'saved active organization ID'
        if ($boundUserId -ne $userId -or $boundOrganizationId -ne $organizationId) {
            throw 'The Label Studio API identity does not match the saved local account.'
        }
    } else {
        if ($null -eq $savedUserId) {
            Add-Member -InputObject $Account -NotePropertyName labelStudioUserId -NotePropertyValue $userId
        } else {
            $Account.labelStudioUserId = $userId
        }
        if ($null -eq $savedOrganizationId) {
            Add-Member -InputObject $Account -NotePropertyName labelStudioActiveOrganizationId -NotePropertyValue $organizationId
        } else {
            $Account.labelStudioActiveOrganizationId = $organizationId
        }
        Write-LabelStudioPrivateJson -Path $Paths.Account -Value $Account
    }
    return [pscustomobject]@{ UserId = $userId; ActiveOrganizationId = $organizationId }
}

function Save-LabelStudioApiToken {
    param(
        [Parameter(Mandatory = $true)][string]$Token,
        [Parameter(Mandatory = $true)][object]$Paths
    )

    if ([string]::IsNullOrWhiteSpace($Token)) { throw 'Label Studio returned an empty PAT.' }
    if ([System.IO.File]::Exists($Paths.Pat)) { throw 'A PAT file already exists; refusing to overwrite a saved token.' }
    Write-LabelStudioPrivateText -Path $Paths.Pat -Text $Token
}

function Merge-LabelStudioPlatformConfig {
    param(
        [object]$Existing,
        [Parameter(Mandatory = $true)][string]$TokenFile
    )

    $config = [ordered]@{}
    if ($null -ne $Existing) {
        if ($Existing -isnot [pscustomobject]) { throw 'platforms.json must contain a JSON object.' }
        foreach ($property in $Existing.PSObject.Properties) {
            if ($property.Name -cne 'labelStudio') {
                $config[$property.Name] = $property.Value
                continue
            }
            if ($null -eq $property.Value) { continue }
            if ($property.Value -isnot [pscustomobject]) { throw 'The existing labelStudio configuration conflicts with the fixed local endpoint.' }
            $settings = @($property.Value.PSObject.Properties)
            $existingUrl = $property.Value.PSObject.Properties['url']
            $existingTokenFile = $property.Value.PSObject.Properties['tokenFile']
            if ($settings.Count -ne 2 -or
                $null -eq $existingUrl -or
                $null -eq $existingTokenFile -or
                $existingUrl.Value -isnot [string] -or
                $existingTokenFile.Value -isnot [string] -or
                $existingUrl.Value -cne 'http://127.0.0.1:8081' -or
                $existingTokenFile.Value -cne $TokenFile) {
                throw 'The existing labelStudio configuration conflicts with the fixed local endpoint; it was not overwritten.'
            }
        }
    }
    $platform = [ordered]@{
        url = 'http://127.0.0.1:8081'
        tokenFile = $TokenFile
    }
    $config['labelStudio'] = $platform
    return $config
}

function Set-LabelStudioPlatformsConfigDacl {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][System.Security.AccessControl.FileSecurity]$SourceDacl
    )

    $accessSection = [System.Security.AccessControl.AccessControlSections]::Access
    $binary = $SourceDacl.GetSecurityDescriptorBinaryForm()
    $destinationDacl = [System.Security.AccessControl.FileSecurity]::new()
    $destinationDacl.SetSecurityDescriptorBinaryForm($binary, $accessSection)
    [System.IO.FileSystemAclExtensions]::SetAccessControl([System.IO.FileInfo]::new($Path), $destinationDacl)
}

function Write-LabelStudioPlatformsConfig {
    param(
        [Parameter(Mandatory = $true)][object]$Paths,
        [Parameter(Mandatory = $true)][string]$TokenFile
    )

    $existingDacl = $null
    $existing = $null
    if ([System.IO.File]::Exists($Paths.PlatformsConfig)) {
        try {
            $accessSection = [System.Security.AccessControl.AccessControlSections]::Access
            $existingDacl = [System.IO.FileSystemAclExtensions]::GetAccessControl([System.IO.FileInfo]::new($Paths.PlatformsConfig), $accessSection)
            $existing = Get-Content -LiteralPath $Paths.PlatformsConfig -Raw | ConvertFrom-Json -ErrorAction Stop
        } catch {
            throw 'Existing platforms.json could not be read safely; it was not changed.'
        }
    }
    $merged = Merge-LabelStudioPlatformConfig -Existing $existing -TokenFile $TokenFile
    $json = (ConvertTo-Json -InputObject $merged -Depth 20) + "`n"
    $directory = Split-Path -Parent $Paths.PlatformsConfig
    $temporary = Join-Path $directory ('.platforms.json.' + [Guid]::NewGuid().ToString('N') + '.tmp')
    try {
        [System.IO.File]::WriteAllText($temporary, $json, [System.Text.UTF8Encoding]::new($false))
        if ($null -ne $existingDacl) {
            Set-LabelStudioPlatformsConfigDacl -Path $temporary -SourceDacl $existingDacl
        } else {
            Set-LabelStudioPrivateAcl -Path $temporary
        }
        if ([System.IO.File]::Exists($Paths.PlatformsConfig)) {
            [System.IO.File]::Replace($temporary, $Paths.PlatformsConfig, [System.Management.Automation.Language.NullString]::Value)
        } else {
            [System.IO.File]::Move($temporary, $Paths.PlatformsConfig)
        }
        if ($null -ne $existingDacl) { Set-LabelStudioPlatformsConfigDacl -Path $Paths.PlatformsConfig -SourceDacl $existingDacl }
    } finally {
        if ([System.IO.File]::Exists($temporary)) { [System.IO.File]::Delete($temporary) }
    }
}

function Remove-LabelStudioBootstrapToken {
    param([Parameter(Mandatory = $true)][object]$Paths)

    $account = Read-LabelStudioPrivateJson -Path $Paths.Account
    if ($null -eq $account) { throw 'The Label Studio account secret file is missing.' }
    $guiAccount = [ordered]@{ email = $account.email; password = $account.password }
    if ($null -ne $account.labelStudioUserId -and $null -ne $account.labelStudioActiveOrganizationId) {
        $guiAccount.labelStudioUserId = $account.labelStudioUserId
        $guiAccount.labelStudioActiveOrganizationId = $account.labelStudioActiveOrganizationId
    }
    Write-LabelStudioPrivateJson -Path $Paths.Account -Value $guiAccount
    if ([System.IO.File]::Exists($Paths.BootstrapEnvironment)) {
        Remove-Item -LiteralPath $Paths.BootstrapEnvironment -Force -ErrorAction Stop
    }
}

function Invoke-LabelStudioApiConfiguration {
    param(
        [Parameter(Mandatory = $true)][object]$Session,
        [Parameter(Mandatory = $true)][object]$Lock,
        [Parameter(Mandatory = $true)][object]$Paths
    )

    Ensure-LabelStudioProfileDirectories -Paths $Paths
    $state = Read-LabelStudioPrivateJson -Path $Paths.State
    if ($null -eq $state) { throw 'Run bootstrap.ps1 init-account before configuring the API.' }
    Assert-LabelStudioBootstrapState -State $state -Lock $Lock -Paths $Paths
    $token = Get-LabelStudioApiToken -Paths $Paths
    Assert-LabelStudioBootstrapActionAllowed -Action 'configure-api' -Phase $state.phase -HasTokenFile ($null -ne $token)
    Assert-LabelStudioServiceOwnership -Session $Session -Lock $Lock -State $state
    Assert-LabelStudioApiHealth
    $account = Read-LabelStudioPrivateJson -Path $Paths.Account
    if ($null -eq $account -or $account.email -isnot [string] -or [string]::IsNullOrWhiteSpace($account.email)) {
        throw 'The saved Label Studio account file is missing a valid email address.'
    }

    if (Test-LabelStudioPatCreationRequired -Phase $state.phase -HasTokenFile ($null -ne $token)) {
        if ($null -eq $account -or [string]::IsNullOrWhiteSpace([string]$account.bootstrapToken)) {
            throw 'The account bootstrap token is missing; refusing to create an API token.'
        }
        $legacyHeaders = @{ Authorization = "Token $($account.bootstrapToken)" }
        $identity = Invoke-LabelStudioApi -Method 'GET' -Path '/api/current-user/whoami' -Headers $legacyHeaders
        [void](Assert-LabelStudioWhoAmIIdentity -Response $identity -Account $account -Paths $Paths)
        $tokens = Invoke-LabelStudioApi -Method 'GET' -Path '/api/token/' -Headers $legacyHeaders
        if (@($tokens.Body).Count -ne 0) {
            throw 'A Label Studio PAT already exists; revoke it in the UI before provisioning a replacement.'
        }

        Set-LabelStudioBootstrapPhase -State $state -Phase 'pat-creation-requested' -Path $Paths.State
        $created = Invoke-LabelStudioApi -Method 'POST' -Path '/api/token/' -Headers $legacyHeaders -Body @{}
        if ($created.StatusCode -ne 201) { throw 'Label Studio did not return the expected PAT creation status.' }
        $tokenProperty = $created.Body.PSObject.Properties['token']
        if ($null -eq $tokenProperty -or $tokenProperty.Value -isnot [string]) {
            throw 'Label Studio PAT creation returned an unexpected response shape; the request will not be repeated.'
        }
        Save-LabelStudioApiToken -Token $tokenProperty.Value -Paths $Paths
        $token = $tokenProperty.Value
        Set-LabelStudioBootstrapPhase -State $state -Phase 'pat-created' -Path $Paths.State
    }

    if ([string]::IsNullOrWhiteSpace($token)) { throw 'The saved Label Studio PAT is unavailable.' }
    $refresh = Invoke-LabelStudioApi -Method 'POST' -Path '/api/token/refresh/' -Body @{ refresh = $token }
    if ($refresh.StatusCode -ne 200 -or
        $null -eq $refresh.Body.PSObject.Properties['access'] -or
        [string]::IsNullOrWhiteSpace([string]$refresh.Body.access)) {
        throw 'Label Studio did not return a usable access token.'
    }
    $bearerHeaders = @{ Authorization = "Bearer $($refresh.Body.access)" }
    $whoAmI = Invoke-LabelStudioApi -Method 'GET' -Path '/api/current-user/whoami' -Headers $bearerHeaders
    [void](Assert-LabelStudioWhoAmIIdentity -Response $whoAmI -Account $account -Paths $Paths)
    $settings = Invoke-LabelStudioApi -Method 'GET' -Path '/api/jwt/settings' -Headers $bearerHeaders
    if ($settings.StatusCode -ne 200 -or $settings.Body.api_tokens_enabled -ne $true) {
        throw 'Label Studio JWT API tokens are not enabled; legacy authentication was left unchanged.'
    }
    if ($settings.Body.legacy_api_tokens_enabled -ne $false) {
        $updatedSettings = Invoke-LabelStudioApi -Method 'POST' -Path '/api/jwt/settings' -Headers $bearerHeaders -Body @{
            api_tokens_enabled = $settings.Body.api_tokens_enabled
            legacy_api_tokens_enabled = $false
        }
        if ($updatedSettings.StatusCode -ne 200 -or $updatedSettings.Body.legacy_api_tokens_enabled -ne $false) {
            throw 'Label Studio did not confirm legacy token authentication was disabled.'
        }
    }
    $verifiedSettings = Invoke-LabelStudioApi -Method 'GET' -Path '/api/jwt/settings' -Headers $bearerHeaders
    if ($verifiedSettings.StatusCode -ne 200 -or $verifiedSettings.Body.legacy_api_tokens_enabled -ne $false) {
        throw 'The Label Studio API settings do not confirm legacy token authentication is disabled.'
    }
    Write-LabelStudioPlatformsConfig -Paths $Paths -TokenFile ([System.IO.Path]::GetFullPath($Paths.Pat))
    Remove-LabelStudioBootstrapToken -Paths $Paths
    Set-LabelStudioBootstrapPhase -State $state -Phase 'configured' -Path $Paths.State
    Write-Output "Label Studio PAT verified and saved at $($Paths.Pat)."
    Write-Output "Open http://localhost:$($Lock.deployment.hostPort) and use the credentials in $($Paths.Account)."
}

function Invoke-LabelStudioBootstrapAction {
    param([Parameter(Mandatory = $true)][string]$SelectedAction)

    $lock = Get-LabelStudioLock -Path (Join-Path $PSScriptRoot 'upstream.lock.json')
    $paths = Get-LabelStudioProfilePaths -Lock $lock
    $session = New-LabelStudioDockerSession -Lock $lock
    Assert-LabelStudioDockerEngine -Session $session
    switch ($SelectedAction) {
        'init-account' { Invoke-LabelStudioAccountInitialization -Session $session -Lock $lock -Paths $paths }
        'configure-api' { Invoke-LabelStudioApiConfiguration -Session $session -Lock $lock -Paths $paths }
        default { throw "Unsupported Label Studio bootstrap action '$SelectedAction'." }
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    Invoke-LabelStudioBootstrapAction -SelectedAction $Action
}
