#requires -Version 7.0
$ErrorActionPreference = 'Stop'
$platformRoot = Split-Path -Parent $PSScriptRoot
$deploymentPath = Join-Path $platformRoot 'label-studio.ps1'
$bootstrapPath = Join-Path $platformRoot 'bootstrap.ps1'
$commonPath = Join-Path $platformRoot 'common.ps1'
$lockPath = Join-Path $platformRoot 'upstream.lock.json'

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

function Assert-ScriptParses {
    param([string]$Path)

    $tokens = $null
    $errors = $null
    [System.Management.Automation.Language.Parser]::ParseFile($Path, [ref]$tokens, [ref]$errors) | Out-Null
    if ($errors.Count -gt 0) { throw "PowerShell parser found errors in '$([System.IO.Path]::GetFileName($Path))'." }
}

Assert-ScriptParses $deploymentPath
Assert-ScriptParses $bootstrapPath
Assert-ScriptParses $commonPath
. $deploymentPath
. $bootstrapPath

$lock = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json
Assert-LabelStudioLock -Lock $lock
Assert-True ($lock.image.repository -ceq 'registry-1.docker.io/heartexlabs/label-studio') 'The pull repository is not pinned to the official Docker Registry endpoint.'
Assert-True ($lock.image.canonicalRepository -ceq 'heartexlabs/label-studio') 'The canonical upstream image namespace was not retained.'
Assert-True ($lock.image.reference -ceq 'registry-1.docker.io/heartexlabs/label-studio:1.23.2@sha256:844f82c5b08de3f77a57c66f480e0036d3c76c6eff53699e8d47686613faa922') 'The locked image reference is not fully qualified with the official registry.'
$syntheticPullError = 'failed GET https://diag-user:diag-password@registry-1.docker.io:443/v2/heartexlabs/label-studio/blobs/layer?X-Amz-Signature=query-signature-secret: 403 Forbidden; Authorization: Bearer auth-header-secret; PAT=pat-secret'
$httpPullFailure = Get-LabelStudioDockerPullFailureSummary -NativeOutput @($syntheticPullError)
Assert-True ($httpPullFailure.category -ceq 'http-status') 'An HTTP pull failure received the wrong diagnostic category.'
Assert-True ($httpPullFailure.statusCode -eq 403) 'The HTTP status code was not retained in the pull summary.'
Assert-True (@($httpPullFailure.endpointHostnames).Count -eq 1 -and $httpPullFailure.endpointHostnames[0] -ceq 'registry-1.docker.io') 'The pull summary did not reduce the URL to its endpoint hostname.'
$httpPullFailureJson = ConvertTo-Json -InputObject $httpPullFailure -Compress -Depth 4
foreach ($secretValue in @('diag-user', 'diag-password', '/v2/heartexlabs/label-studio/blobs/layer', 'query-signature-secret', 'Authorization', 'auth-header-secret', 'pat-secret')) {
    Assert-True (-not $httpPullFailureJson.Contains($secretValue)) 'The pull summary retained credentials, URL details, or a token value.'
}
$timeoutPullFailure = Get-LabelStudioDockerPullFailureSummary -NativeOutput @('request timed out while waiting for response headers')
Assert-True ($timeoutPullFailure.category -ceq 'timeout') 'A timed-out pull received the wrong diagnostic category.'
$dnsPullFailure = Get-LabelStudioDockerPullFailureSummary -NativeOutput @('dial tcp: lookup registry-1.docker.io: no such host')
Assert-True ($dnsPullFailure.category -ceq 'dns') 'A DNS pull failure received the wrong diagnostic category.'
$tlsPullFailure = Get-LabelStudioDockerPullFailureSummary -NativeOutput @('x509: certificate signed by unknown authority')
Assert-True ($tlsPullFailure.category -ceq 'tls') 'A TLS pull failure received the wrong diagnostic category.'
$proxyPullFailure = Get-LabelStudioDockerPullFailureSummary -NativeOutput @('proxyconnect tcp: dial tcp proxy.internal:8080: connect: connection refused')
Assert-True ($proxyPullFailure.category -ceq 'proxy') 'A proxy pull failure received the wrong diagnostic category.'
$connectionPullFailure = Get-LabelStudioDockerPullFailureSummary -NativeOutput @('dial tcp 127.0.0.1:443: connect: connection refused')
Assert-True ($connectionPullFailure.category -ceq 'connection') 'A network connection failure received the wrong diagnostic category.'
$unknownPullFailure = Get-LabelStudioDockerPullFailureSummary -NativeOutput @('opaque failure body-secret-value')
$unknownPullFailureJson = ConvertTo-Json -InputObject $unknownPullFailure -Compress -Depth 4
Assert-True ($unknownPullFailure.category -ceq 'unknown') 'An unclassified pull failure did not use the generic category.'
Assert-True ($unknownPullFailureJson -ceq '{"category":"unknown","statusCode":null,"endpointHostnames":[]}') 'The unknown pull summary exposed fields beyond its fixed generic shape.'
Assert-True (-not $unknownPullFailureJson.Contains('body-secret-value')) 'The unknown pull summary included the raw error body.'
$defaultRegistryLock = $lock | ConvertTo-Json -Depth 8 | ConvertFrom-Json
$defaultRegistryLock.image.reference = 'heartexlabs/label-studio:1.23.2@sha256:844f82c5b08de3f77a57c66f480e0036d3c76c6eff53699e8d47686613faa922'
Assert-Throws { Assert-LabelStudioLock -Lock $defaultRegistryLock } 'The Docker Hub default-registry image reference was accepted.'
$mirrorLock = $lock | ConvertTo-Json -Depth 8 | ConvertFrom-Json
$mirrorLock.image.repository = 'docker.1panel.live/heartexlabs/label-studio'
$mirrorLock.image.reference = 'docker.1panel.live/heartexlabs/label-studio:1.23.2@sha256:844f82c5b08de3f77a57c66f480e0036d3c76c6eff53699e8d47686613faa922'
Assert-Throws { Assert-LabelStudioLock -Lock $mirrorLock } 'A third-party registry was accepted in the deployment lock.'
$wrongCanonicalLock = $lock | ConvertTo-Json -Depth 8 | ConvertFrom-Json
$wrongCanonicalLock.image.canonicalRepository = 'third-party/label-studio'
Assert-Throws { Assert-LabelStudioLock -Lock $wrongCanonicalLock } 'The canonical upstream image namespace could be changed.'
$wrongHostLock = $lock | ConvertTo-Json -Depth 8 | ConvertFrom-Json
$wrongHostLock.deployment.hostIp = '0.0.0.0'
Assert-Throws { Assert-LabelStudioLock -Lock $wrongHostLock } 'A non-loopback host binding was accepted from the lock.'
$wrongPortLock = $lock | ConvertTo-Json -Depth 8 | ConvertFrom-Json
$wrongPortLock.deployment.containerPort = 9000
Assert-Throws { Assert-LabelStudioLock -Lock $wrongPortLock } 'An unexpected container port was accepted from the lock.'
$wrongImageLock = $lock | ConvertTo-Json -Depth 8 | ConvertFrom-Json
$wrongImageLock.image.reference = 'heartexlabs/label-studio:latest'
Assert-Throws { Assert-LabelStudioLock -Lock $wrongImageLock } 'An unlocked image reference was accepted.'
$imageReference = $lock.image.reference
$lockedImage = [pscustomobject]@{
    Os = 'linux'
    Architecture = 'amd64'
    RepoDigests = @("$($lock.image.repository)@$($lock.image.linuxAmd64Digest)")
}
Assert-LabelStudioImagePolicy -ImageInfo $lockedImage -Lock $lock
Assert-Throws {
    $wrongDigest = [pscustomobject]@{ Os = 'linux'; Architecture = 'amd64'; RepoDigests = @("$($lock.image.repository)@sha256:wrong") }
    Assert-LabelStudioImagePolicy -ImageInfo $wrongDigest -Lock $lock
} 'An image with a different manifest digest was accepted.'
foreach ($wrongRepository in @('heartexlabs/label-studio', 'docker.1panel.live/heartexlabs/label-studio')) {
    Assert-Throws {
        $wrongRepositoryImage = [pscustomobject]@{
            Os = 'linux'
            Architecture = 'amd64'
            RepoDigests = @("$wrongRepository@$($lock.image.linuxAmd64Digest)")
        }
        Assert-LabelStudioImagePolicy -ImageInfo $wrongRepositoryImage -Lock $lock
    } "An image from '$wrongRepository' with the locked digest was accepted."
}

$dockerSession = New-LabelStudioDockerSession -Lock $lock
Assert-True (-not (Test-Path -LiteralPath $dockerSession.ConfigDirectory)) 'The Docker config path was created.'
Assert-True ($dockerSession.Prefix[0] -ceq '--config') 'Docker does not receive the isolated config path.'
Assert-True ($dockerSession.Prefix[1] -ceq $dockerSession.ConfigDirectory) 'Docker config path differs from the generated unique path.'
Assert-True ($dockerSession.Prefix[3] -ceq 'npipe:////./pipe/dockerDesktopLinuxEngine') 'Docker endpoint is not the locked Linux engine pipe.'
$dockerSessionFunction = (Get-Command New-LabelStudioDockerSession).Definition
Assert-True ($dockerSessionFunction -notmatch 'CreateDirectory|WriteAllText|Remove-Item|Remove-LabelStudioDockerSession') 'Docker config isolation performs filesystem side effects.'
$dockerInvoker = (Get-Command Invoke-LabelStudioDocker).Definition
$pullInvocationIndex = $dockerInvoker.IndexOf('$nativeOutput = & docker @prefix @arguments 2>&1', [System.StringComparison]::Ordinal)
$pullExitCodeIndex = if ($pullInvocationIndex -ge 0) { $dockerInvoker.IndexOf('$exitCode = $LASTEXITCODE', $pullInvocationIndex, [System.StringComparison]::Ordinal) } else { -1 }
$genericSuppressionIndex = $dockerInvoker.IndexOf('$output = & docker @prefix @arguments 2>$null', [System.StringComparison]::Ordinal)
Assert-True ($dockerInvoker.Contains('$arguments[0] -ceq ''pull''') -and $pullInvocationIndex -ge 0) 'The pull action does not capture its native diagnostic stream.'
Assert-True ($pullExitCodeIndex -gt $pullInvocationIndex -and $genericSuppressionIndex -gt $pullExitCodeIndex) 'The pull exit code is not captured before diagnostics are transformed, or other Docker actions no longer suppress output.'
Assert-True (-not $dockerInvoker.Contains('Output = $nativeOutput')) 'The pull action returns raw Docker output.'

$emptyApiBody = ConvertFrom-LabelStudioApiJson -Json '[]'
Assert-True ($emptyApiBody.Value -is [array] -and $emptyApiBody.Value.Count -eq 0) 'An empty PAT list lost its JSON array shape.'
$emptyApiResponse = [pscustomobject]@{ StatusCode = 200; Body = $emptyApiBody.Value }
Assert-True (@($emptyApiResponse.Body).Count -eq 0) 'An empty PAT response was misread as containing an existing token.'
$nonemptyApiBody = ConvertFrom-LabelStudioApiJson -Json '[{"id":1}]'
Assert-True ($nonemptyApiBody.Value -is [array] -and $nonemptyApiBody.Value.Count -eq 1) 'A non-empty API array lost its JSON array shape.'
$nonemptyApiResponse = [pscustomobject]@{ StatusCode = 200; Body = $nonemptyApiBody.Value }
Assert-True (@($nonemptyApiResponse.Body).Count -eq 1) 'A non-empty PAT response lost its existing token record.'
$decodedIdentity = ConvertFrom-LabelStudioApiJson -Json '{"id":101,"active_organization":202,"email":"agent-owned@localhost.invalid"}'
Assert-True (($decodedIdentity.Value.id -is [int] -or $decodedIdentity.Value.id -is [long]) -and
    ($decodedIdentity.Value.active_organization -is [int] -or $decodedIdentity.Value.active_organization -is [long])) 'Whoami numeric IDs did not retain an integer type after JSON parsing.'
$generatedAccount = New-LabelStudioAccountSecret -Lock $lock
$emailSuffix = ([regex]::Match($generatedAccount.email, '^agent-([A-Za-z0-9_-]+)@localhost\.invalid$')).Groups[1].Value
Assert-True ($emailSuffix -cne $generatedAccount.password.Substring(0, 16)) 'The generated email reuses part of the account password.'

$expectedLabels = [pscustomobject]@{
    'io.personal-agent.platform' = 'label-studio'
    'io.personal-agent.project' = 'personal-agent-label-studio'
    'io.personal-agent.role' = 'service'
    'io.personal-agent.bootstrap-id' = 'test-bootstrap-id'
}
$volume = [pscustomobject]@{
    Name = 'personal-agent-label-studio_data'
    Labels = [pscustomobject]@{
        'io.personal-agent.platform' = 'label-studio'
        'io.personal-agent.project' = 'personal-agent-label-studio'
        'io.personal-agent.role' = 'data'
        'io.personal-agent.bootstrap-id' = 'test-bootstrap-id'
    }
}
$container = [pscustomobject]@{
    Name = '/personal-agent-label-studio'
    Config = [pscustomobject]@{
        Image = $imageReference
        Labels = $expectedLabels
        User = '1001'
        Env = @(
            'LABEL_STUDIO_DISABLE_SIGNUP_WITHOUT_LINK=true',
            'LABEL_STUDIO_LOG_LEVEL=WARNING'
        )
        Healthcheck = [pscustomobject]@{
            Test = @('CMD-SHELL', 'curl -fsS http://127.0.0.1:8080/health/ || exit 1')
        }
    }
    HostConfig = [pscustomobject]@{
        PortBindings = [pscustomobject]@{
            '8080/tcp' = @([pscustomobject]@{ HostIp = '127.0.0.1'; HostPort = '8081' })
        }
        RestartPolicy = [pscustomobject]@{ Name = 'unless-stopped' }
        Memory = 2147483648
        NanoCpus = 2000000000
    }
    Mounts = @([pscustomobject]@{
        Type = 'volume'
        Name = 'personal-agent-label-studio_data'
        Destination = '/label-studio/data'
        RW = $true
    })
}

Assert-LabelStudioVolumeOwnership -Volume $volume
Assert-LabelStudioVolumeOwnership -Volume $volume -Lock $lock -BootstrapId 'test-bootstrap-id'
Assert-LabelStudioContainerPolicy -Container $container -Lock $lock
$defaultRegistryContainer = $container | ConvertTo-Json -Depth 8 | ConvertFrom-Json
$defaultRegistryContainer.Config.Image = 'heartexlabs/label-studio:1.23.2@sha256:844f82c5b08de3f77a57c66f480e0036d3c76c6eff53699e8d47686613faa922'
Assert-Throws { Assert-LabelStudioContainerPolicy -Container $defaultRegistryContainer -Lock $lock } 'A container using the Docker Hub default-registry alias was accepted.'

$foreignVolume = $volume | ConvertTo-Json -Depth 5 | ConvertFrom-Json
$foreignVolume.Labels.'io.personal-agent.project' = 'unrelated-project'
Assert-Throws { Assert-LabelStudioVolumeOwnership -Volume $foreignVolume } 'Foreign volume was accepted.'
Assert-Throws { Assert-LabelStudioVolumeOwnership -Volume $volume -Lock $lock -BootstrapId 'different-bootstrap-id' } 'A volume owned by a different bootstrap state was accepted.'

$foreignContainer = $container | ConvertTo-Json -Depth 8 | ConvertFrom-Json
$foreignContainer.HostConfig.PortBindings.'8080/tcp'[0].HostIp = '0.0.0.0'
Assert-Throws { Assert-LabelStudioContainerPolicy -Container $foreignContainer -Lock $lock } 'Non-loopback port binding was accepted.'

$secretEnvironmentContainer = $container | ConvertTo-Json -Depth 8 | ConvertFrom-Json
$secretEnvironmentContainer.Config.Env += 'LABEL_STUDIO_PASSWORD=must-not-enter-service-env'
Assert-Throws { Assert-LabelStudioContainerPolicy -Container $secretEnvironmentContainer -Lock $lock } 'Bootstrap secret reached the service environment.'

$existingConfig = '{"opik":{"url":"http://127.0.0.1:5173","projectName":"agent","datasetName":"tasks"},"otherPlatform":{"retain":true},"labelStudio":{"url":"http://127.0.0.1:8081","tokenFile":"C:\\Users\\test\\.personal-agent\\agent\\platforms\\label-studio\\token.txt"}}' | ConvertFrom-Json
$mergedConfig = Merge-LabelStudioPlatformConfig -Existing $existingConfig -TokenFile 'C:\Users\test\.personal-agent\agent\platforms\label-studio\token.txt'
Assert-True ($mergedConfig.opik.projectName -ceq 'agent') 'Merging Label Studio removed the existing Opik configuration.'
Assert-True ($mergedConfig.otherPlatform.retain -eq $true) 'Merging Label Studio removed an unknown platform setting.'
Assert-True ($mergedConfig.labelStudio.url -ceq 'http://127.0.0.1:8081') 'The Label Studio URL is not the fixed loopback endpoint.'
Assert-True ($mergedConfig.labelStudio.tokenFile -ceq 'C:\Users\test\.personal-agent\agent\platforms\label-studio\token.txt') 'The token file path was not merged.'
Assert-True (@($mergedConfig.labelStudio.Keys).Count -eq 2) 'The labelStudio object has fields outside url and tokenFile.'
$conflictingConfig = '{"labelStudio":{"url":"http://127.0.0.1:8082","tokenFile":"other-token"}}' | ConvertFrom-Json
Assert-Throws { Merge-LabelStudioPlatformConfig -Existing $conflictingConfig -TokenFile 'C:\Users\test\.personal-agent\agent\platforms\label-studio\token.txt' } 'A different existing Label Studio configuration was overwritten.'
$secretConfig = '{"labelStudio":{"url":"http://127.0.0.1:8081","tokenFile":"C:\\Users\\test\\.personal-agent\\agent\\platforms\\label-studio\\token.txt","apiKey":"must-not-be-overwritten"}}' | ConvertFrom-Json
Assert-Throws { Merge-LabelStudioPlatformConfig -Existing $secretConfig -TokenFile 'C:\Users\test\.personal-agent\agent\platforms\label-studio\token.txt' } 'A Label Studio object with an unexpected secret field was overwritten.'

function Set-SyntheticProtectedDacl {
    param([string]$Path, [switch]$Directory)

    $sections = [System.Security.AccessControl.AccessControlSections]::Access
    if ($Directory) {
        $fileSystemInfo = [System.IO.DirectoryInfo]::new($Path)
        $security = [System.IO.FileSystemAclExtensions]::GetAccessControl($fileSystemInfo, $sections)
    } else {
        $fileSystemInfo = [System.IO.FileInfo]::new($Path)
        $security = [System.IO.FileSystemAclExtensions]::GetAccessControl($fileSystemInfo, $sections)
    }
    $security.SetAccessRuleProtection($true, $false)
    foreach ($rule in $security.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
        [void]$security.RemoveAccessRuleSpecific($rule)
    }

    $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $systemSid = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $usersSid = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
    $inheritance = if ($Directory) {
        [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    } else {
        [System.Security.AccessControl.InheritanceFlags]::None
    }
    $propagation = [System.Security.AccessControl.PropagationFlags]::None
    $allow = [System.Security.AccessControl.AccessControlType]::Allow
    $security.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($currentSid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inheritance, $propagation, $allow))
    $security.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($systemSid, [System.Security.AccessControl.FileSystemRights]::FullControl, $inheritance, $propagation, $allow))
    $security.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($usersSid, [System.Security.AccessControl.FileSystemRights]::ReadAndExecute, $inheritance, $propagation, $allow))
    if ($Directory) {
        [System.IO.FileSystemAclExtensions]::SetAccessControl($fileSystemInfo, [System.Security.AccessControl.DirectorySecurity]$security)
    } else {
        [System.IO.FileSystemAclExtensions]::SetAccessControl($fileSystemInfo, [System.Security.AccessControl.FileSecurity]$security)
    }
}

function Assert-SyntheticPrivateDacl {
    param([string]$Path, [switch]$Directory)

    $sections = [System.Security.AccessControl.AccessControlSections]::Access
    if ($Directory) {
        $security = [System.IO.FileSystemAclExtensions]::GetAccessControl([System.IO.DirectoryInfo]::new($Path), $sections)
    } else {
        $security = [System.IO.FileSystemAclExtensions]::GetAccessControl([System.IO.FileInfo]::new($Path), $sections)
    }
    Assert-True $security.AreAccessRulesProtected 'A private DACL still inherits from its parent.'
    $rules = @($security.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
    Assert-True ($rules.Count -eq 2) 'A private DACL contains ACEs beyond the current user and SYSTEM.'

    $currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $systemSid = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-18')
    $expectedInheritance = if ($Directory) {
        [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
    } else {
        [System.Security.AccessControl.InheritanceFlags]::None
    }
    $currentAllowCount = 0
    $systemAllowCount = 0
    foreach ($rule in $rules) {
        $ruleSid = [System.Security.Principal.SecurityIdentifier]$rule.IdentityReference
        Assert-True ($rule.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow) 'A private DACL contains a deny ACE.'
        Assert-True ($rule.FileSystemRights -eq [System.Security.AccessControl.FileSystemRights]::FullControl) 'A private DACL rule does not grant FullControl.'
        Assert-True (-not $rule.IsInherited -and $rule.InheritanceFlags -eq $expectedInheritance -and $rule.PropagationFlags -eq [System.Security.AccessControl.PropagationFlags]::None) 'A private DACL rule has unexpected inheritance flags.'
        if ($ruleSid -eq $currentSid) { $currentAllowCount++ }
        elseif ($ruleSid -eq $systemSid) { $systemAllowCount++ }
        else { throw 'A private DACL retained an unexpected principal.' }
    }
    Assert-True ($currentAllowCount -eq 1 -and $systemAllowCount -eq 1) 'A private DACL is missing its current user or SYSTEM allow ACE.'
}

function Assert-SyntheticDaclMatches {
    param([object]$Expected, [object]$Actual)

    Assert-True ($Expected.AreAccessRulesProtected -eq $Actual.AreAccessRulesProtected) 'The platforms.json DACL inheritance boundary changed.'
    $targetType = [System.Security.Principal.SecurityIdentifier]
    $expectedRules = @($Expected.GetAccessRules($true, $true, $targetType))
    $actualRules = @($Actual.GetAccessRules($true, $true, $targetType))
    Assert-True ($expectedRules.Count -eq $actualRules.Count) 'The platforms.json DACL ACE count changed.'
    foreach ($expectedRule in $expectedRules) {
        $expectedSid = [System.Security.Principal.SecurityIdentifier]$expectedRule.IdentityReference
        $matches = @($actualRules | Where-Object {
            $actualSid = [System.Security.Principal.SecurityIdentifier]$_.IdentityReference
            $actualSid -eq $expectedSid -and
            [int]$_.FileSystemRights -eq [int]$expectedRule.FileSystemRights -and
            $_.AccessControlType -eq $expectedRule.AccessControlType -and
            $_.IsInherited -eq $expectedRule.IsInherited -and
            $_.InheritanceFlags -eq $expectedRule.InheritanceFlags -and
            $_.PropagationFlags -eq $expectedRule.PropagationFlags
        })
        Assert-True ($matches.Count -eq 1) 'A platforms.json DACL ACE was not preserved field by field.'
    }
}

function Get-SyntheticFileAclObservation {
    param([string]$Path)

    $sections = [System.Security.AccessControl.AccessControlSections]::Access
    $security = [System.IO.FileSystemAclExtensions]::GetAccessControl([System.IO.FileInfo]::new($Path), $sections)
    $usersSid = [System.Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
    $readData = [System.Security.AccessControl.FileSystemRights]::ReadData
    $usersCanRead = @($security.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | Where-Object {
        $_.IdentityReference -eq $usersSid -and
        $_.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and
        [int]($_.FileSystemRights -band $readData) -ne 0
    }).Count -gt 0
    return [pscustomobject]@{
        Content = [System.IO.File]::ReadAllText($Path)
        UsersCanRead = $usersCanRead
        DaclProtected = $security.AreAccessRulesProtected
    }
}

$aclTestRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('label-studio-acl-policy-' + [Guid]::NewGuid().ToString('N'))
[System.IO.Directory]::CreateDirectory($aclTestRoot) | Out-Null
$privateDirectory = Join-Path $aclTestRoot 'private-directory'
[System.IO.Directory]::CreateDirectory($privateDirectory) | Out-Null
Set-SyntheticProtectedDacl -Path $privateDirectory -Directory
$directoryAclError = $null
$directoryPrivilegeFailure = $false
try {
    Set-LabelStudioPrivateAcl -Path $privateDirectory -Directory
} catch {
    $directoryAclError = $_.Exception.GetType().FullName
    $exception = $_.Exception
    while ($null -ne $exception) {
        if ($exception.GetType().FullName -ceq 'System.Security.AccessControl.PrivilegeNotHeldException' -or
            $exception.Message -match 'SeSecurityPrivilege') {
            $directoryPrivilegeFailure = $true
        }
        $exception = $exception.InnerException
    }
}
if ($null -ne $directoryAclError) {
    Assert-True $directoryPrivilegeFailure "The old ACL path failed with unexpected exception '$directoryAclError'."
}
Assert-True ($null -eq $directoryAclError) "Setting the private directory DACL failed with '$directoryAclError'."
Assert-SyntheticPrivateDacl -Path $privateDirectory -Directory

$privateFile = Join-Path $privateDirectory 'synthetic-account.json'
[System.IO.File]::WriteAllText($privateFile, '{"value":"old synthetic content"}')
Set-SyntheticProtectedDacl -Path $privateFile
$originalPrivateAclImplementation = (Get-Command Set-LabelStudioPrivateAcl -CommandType Function).ScriptBlock
$script:privateFileAclObservations = [System.Collections.Generic.List[object]]::new()
$script:observedPrivateFilePath = $privateFile
function Set-LabelStudioPrivateAcl {
    param([string]$Path, [switch]$Directory)

    $observation = $null
    if (-not $Directory -and $Path -ceq $script:observedPrivateFilePath) {
        $observation = [pscustomobject]@{
            Before = Get-SyntheticFileAclObservation -Path $Path
            After = $null
        }
        $script:privateFileAclObservations.Add($observation)
    }
    & $script:originalPrivateAclImplementation -Path $Path -Directory:$Directory
    if ($null -ne $observation) { $observation.After = Get-SyntheticFileAclObservation -Path $Path }
}
$replacementError = $null
try {
    Write-LabelStudioPrivateText -Path $privateFile -Text '{"value":"new synthetic content"}'
} catch {
    $replacementError = "$($_.Exception.GetType().FullName): $($_.Exception.Message)"
} finally {
    Set-Item -Path Function:\Set-LabelStudioPrivateAcl -Value $originalPrivateAclImplementation
}
Assert-True ($null -eq $replacementError) "Writing and replacing a private file failed with '$replacementError'."
Assert-True ((Get-Content -LiteralPath $privateFile -Raw) -ceq '{"value":"new synthetic content"}') 'The private file replacement did not preserve its synthetic content.'
$publishedFileObservations = @($script:privateFileAclObservations | Where-Object { $_.Before.Content -ceq '{"value":"new synthetic content"}' })
$publishedWithUsersRead = @($publishedFileObservations | Where-Object { $_.Before.UsersCanRead }).Count
Assert-True ($publishedWithUsersRead -eq 0) 'The new content was visible at an ACL-call boundary while the destination still granted Users read access.'
Assert-True ($script:privateFileAclObservations.Count -eq 2) 'An existing private file was not secured both before and after replacement.'
$preReplacementAcl = $script:privateFileAclObservations[0]
$publishedFileAcl = $script:privateFileAclObservations[1]
Assert-True ($preReplacementAcl.Before.Content -ceq '{"value":"old synthetic content"}' -and $preReplacementAcl.Before.UsersCanRead -and -not $preReplacementAcl.After.UsersCanRead) 'The existing file DACL was not narrowed while its old content was still in place.'
Assert-True ($publishedFileAcl.Before.Content -ceq '{"value":"new synthetic content"}' -and -not $publishedFileAcl.Before.UsersCanRead -and -not $publishedFileAcl.After.UsersCanRead) 'The new content was published while the destination still granted Users read access.'
Assert-SyntheticPrivateDacl -Path $privateFile

$platformsDirectory = Join-Path $aclTestRoot 'platforms-config'
[System.IO.Directory]::CreateDirectory($platformsDirectory) | Out-Null
$platformsPath = Join-Path $platformsDirectory 'platforms.json'
[System.IO.File]::WriteAllText($platformsPath, '{"opik":{"projectName":"synthetic"}}')
Set-SyntheticProtectedDacl -Path $platformsPath
$accessSections = [System.Security.AccessControl.AccessControlSections]::Access
$platformsDaclBefore = [System.IO.FileSystemAclExtensions]::GetAccessControl([System.IO.FileInfo]::new($platformsPath), $accessSections)
$syntheticTokenFile = Join-Path $platformsDirectory 'synthetic-pat.txt'
$platformsAclError = $null
try {
    Write-LabelStudioPlatformsConfig -Paths ([pscustomobject]@{ PlatformsConfig = $platformsPath }) -TokenFile $syntheticTokenFile
} catch {
    $platformsAclError = $_.Exception.GetType().FullName
}
Assert-True ($null -eq $platformsAclError) 'Merging platforms.json attempted to write security sections beyond its DACL.'
$mergedSyntheticConfig = Get-Content -LiteralPath $platformsPath -Raw | ConvertFrom-Json
Assert-True ($mergedSyntheticConfig.opik.projectName -ceq 'synthetic') 'Writing Label Studio removed the existing synthetic Opik configuration.'
Assert-True ($mergedSyntheticConfig.labelStudio.url -ceq 'http://127.0.0.1:8081' -and $mergedSyntheticConfig.labelStudio.tokenFile -ceq $syntheticTokenFile) 'The synthetic Label Studio config merge did not complete.'
$platformsDaclAfter = [System.IO.FileSystemAclExtensions]::GetAccessControl([System.IO.FileInfo]::new($platformsPath), $accessSections)
Assert-SyntheticDaclMatches -Expected $platformsDaclBefore -Actual $platformsDaclAfter

$testPaths = [pscustomobject]@{
    ServiceUrl = 'http://127.0.0.1:8081'
    Account = 'C:\profile\platforms\label-studio\account.json'
    Pat = 'C:\profile\platforms\label-studio\pat.txt'
}
$bootstrapState = [pscustomobject]@{
    schemaVersion = 1
    project = 'personal-agent-label-studio'
    volume = 'personal-agent-label-studio_data'
    bootstrapId = 'test-bootstrap-id'
    serviceUrl = $testPaths.ServiceUrl
    accountFile = $testPaths.Account
    patFile = $testPaths.Pat
}
Assert-LabelStudioBootstrapState -State $bootstrapState -Lock $lock -Paths $testPaths
$wrongStateUrl = $bootstrapState | ConvertTo-Json -Depth 5 | ConvertFrom-Json
$wrongStateUrl.serviceUrl = 'http://127.0.0.1:8082'
Assert-Throws { Assert-LabelStudioBootstrapState -State $wrongStateUrl -Lock $lock -Paths $testPaths } 'Bootstrap state from a different URL was accepted.'

Assert-LabelStudioBootstrapActionAllowed -Action 'init-account' -Phase 'new' -HasTokenFile $false
foreach ($initPhase in @('new', 'credentials-prepared')) {
    Assert-Throws { Assert-LabelStudioBootstrapActionAllowed -Action 'init-account' -Phase $initPhase -HasTokenFile $true } "Account initialization accepted an existing PAT file in phase '$initPhase'."
}
Assert-Throws { Assert-LabelStudioBootstrapActionAllowed -Action 'init-account' -Phase 'init-requested' -HasTokenFile $false } 'An uncertain account initialization was allowed to run again.'
Assert-Throws { Assert-LabelStudioBootstrapActionAllowed -Action 'configure-api' -Phase 'pat-creation-requested' -HasTokenFile $false } 'An uncertain PAT creation was allowed to issue a second POST.'
Assert-LabelStudioBootstrapActionAllowed -Action 'configure-api' -Phase 'pat-creation-requested' -HasTokenFile $true
Assert-Throws { Assert-LabelStudioBootstrapActionAllowed -Action 'configure-api' -Phase 'account-initialized' -HasTokenFile $true } 'An account-initialized state accepted an unexpected PAT file.'
Assert-True (Test-LabelStudioPatCreationRequired -Phase 'account-initialized' -HasTokenFile $false) 'The initial PAT request was not selected.'
Assert-True (-not (Test-LabelStudioPatCreationRequired -Phase 'pat-creation-requested' -HasTokenFile $true)) 'An uncertain PAT request was selected for retry.'
Assert-True (-not (Test-LabelStudioPatCreationRequired -Phase 'account-initialized' -HasTokenFile $true)) 'A saved PAT was not reused.'

$bootstrapSource = Get-Content -LiteralPath $bootstrapPath -Raw
$requestMark = $bootstrapSource.IndexOf("-Phase 'pat-creation-requested'", [System.StringComparison]::Ordinal)
$patPost = $bootstrapSource.IndexOf("-Method 'POST' -Path '/api/token/'", [System.StringComparison]::Ordinal)
Assert-True ($requestMark -ge 0 -and $patPost -gt $requestMark) 'The PAT request state is not persisted before POST /api/token/.'
Assert-True ($bootstrapSource -notmatch 'Write-Output\s+\$token|Write-Host\s+\$token') 'The bootstrap script prints the PAT value.'
Assert-True ($bootstrapSource -notmatch 'Invoke-WebRequest|Invoke-RestMethod') 'API requests must use the loopback-only HTTP handler that disables proxy and redirects.'

$deploymentSource = Get-Content -LiteralPath $deploymentPath -Raw
Assert-True ($deploymentSource -notmatch 'docker\s+compose|--pull=missing|--build') 'The Label Studio launcher uses Compose, pulling, or build behavior.'
Assert-True ($deploymentSource.Contains("'--pull=never'")) 'start-local does not enforce the local-only image policy.'

$script:testStartState = $bootstrapState | ConvertTo-Json -Depth 5 | ConvertFrom-Json
Add-Member -InputObject $script:testStartState -NotePropertyName phase -NotePropertyValue 'configured'
$script:testStartContainer = $container | ConvertTo-Json -Depth 10 | ConvertFrom-Json
Add-Member -InputObject $script:testStartContainer -NotePropertyName State -NotePropertyValue ([pscustomobject]@{
    Status = 'running'
    Health = [pscustomobject]@{ Status = 'starting' }
})
$script:healthWaitCalls = 0
$script:healthWaitFails = $false
function Get-LabelStudioProfilePaths {
    param([object]$Lock)
    return $script:testPaths
}
function Get-LabelStudioBootstrapState {
    param([object]$Paths, [switch]$Required)
    return $script:testStartState
}
function Get-LabelStudioDockerObject {
    param([object]$Session, [string]$Kind, [string]$Name, [switch]$Optional)
    switch ($Kind) {
        'image' { return $lockedImage }
        'volume' { return $volume }
        'container' { return $script:testStartContainer }
        default { throw "Unexpected synthetic Docker object kind '$Kind'." }
    }
}
function Wait-LabelStudioHealthy {
    param([object]$Session, [object]$Lock)
    $script:healthWaitCalls++
    if ($script:healthWaitFails) { throw 'Synthetic health wait failure.' }
}

$testStartSession = [pscustomobject]@{ Synthetic = $true }
$startOutput = @(Start-LabelStudioLocal -Session $testStartSession -Lock $lock)
Assert-True ($script:healthWaitCalls -eq 1) 'start-local did not wait for health when the owned container was already running.'
Assert-True ($startOutput -contains 'Label Studio is healthy at http://localhost:8081.') 'The already-running branch did not report the verified health status.'
$script:healthWaitFails = $true
$script:healthWaitCalls = 0
$waitFailure = $null
try {
    [void](Start-LabelStudioLocal -Session $testStartSession -Lock $lock)
} catch {
    $waitFailure = $_.Exception.Message
}
Assert-True ($script:healthWaitCalls -eq 1) 'start-local skipped the health wait failure for an already-running container.'
Assert-True ($waitFailure -ceq 'Synthetic health wait failure.') 'start-local hid the health wait failure for an already-running container.'

$script:syntheticBootstrapEnvironment = Join-Path ([System.IO.Path]::GetTempPath()) ('label-studio-policy-' + [Guid]::NewGuid().ToString('N') + '.env')
Assert-True (-not [System.IO.File]::Exists($script:syntheticBootstrapEnvironment)) 'The unique synthetic bootstrap environment path already exists.'
$script:configPaths = [pscustomobject]@{
    State = 'C:\synthetic\bootstrap-state.json'
    Account = 'C:\synthetic\account.json'
    Pat = 'C:\synthetic\pat.txt'
    BootstrapEnvironment = $script:syntheticBootstrapEnvironment
    PlatformsConfig = 'C:\synthetic\platforms.json'
    ServiceUrl = 'http://127.0.0.1:8081'
}
$script:configEvents = [System.Collections.Generic.List[string]]::new()
$script:configPatPosts = 0
$script:configSettingsPosts = 0
$script:configWrites = 0
$script:configBootstrapRemovals = 0
$script:configLegacyEnabled = $false
function Reset-SyntheticLabelStudioConfiguration {
    param([string]$Phase, [bool]$HasTokenFile, [string]$BearerEmail)

    $script:configState = [pscustomobject]@{
        schemaVersion = 1
        phase = $Phase
        project = $lock.deployment.project
        volume = $lock.deployment.volume
        bootstrapId = 'synthetic-bootstrap-id'
        serviceUrl = $script:configPaths.ServiceUrl
        accountFile = $script:configPaths.Account
        patFile = $script:configPaths.Pat
    }
    $bootstrapToken = if ($Phase -ceq 'configured') { $null } else { 'synthetic-bootstrap-token' }
    $script:configAccount = [pscustomobject]@{
        email = 'agent-owned@localhost.invalid'
        password = 'synthetic-password'
        bootstrapToken = $bootstrapToken
        labelStudioUserId = [long]101
        labelStudioActiveOrganizationId = [long]202
    }
    $script:configHasTokenFile = $HasTokenFile
    $script:configToken = 'synthetic-pat'
    $script:configBearerEmail = $BearerEmail
    $script:configBearerUserId = [long]101
    $script:configBearerOrganizationId = [long]202
    $script:configLegacyEmail = 'agent-owned@localhost.invalid'
    $script:configLegacyUserId = [long]101
    $script:configLegacyOrganizationId = [long]202
    $script:configLegacyEnabled = $false
    $script:configPatPosts = 0
    $script:configSettingsPosts = 0
    $script:configWrites = 0
    $script:configBootstrapRemovals = 0
    $script:configEvents.Clear()
}
function Ensure-LabelStudioProfileDirectories {
    param([object]$Paths)
}
function Read-LabelStudioPrivateJson {
    param([string]$Path)
    if ($Path -ceq $script:configPaths.State) { return $script:configState }
    if ($Path -ceq $script:configPaths.Account) { return $script:configAccount }
    throw 'Unexpected synthetic private JSON path.'
}
function Write-LabelStudioPrivateJson {
    param([string]$Path, [object]$Value)
    if ($Path -ceq $script:configPaths.State) { $script:configState = $Value; return }
    if ($Path -ceq $script:configPaths.Account) { $script:configAccount = $Value; $script:configEvents.Add('account-write'); return }
    throw 'Unexpected synthetic private JSON path.'
}
function Get-LabelStudioApiToken {
    param([object]$Paths)
    if ($script:configHasTokenFile) { return $script:configToken }
    return $null
}
function Save-LabelStudioApiToken {
    param([string]$Token, [object]$Paths)
    $script:configHasTokenFile = $true
    $script:configToken = $Token
}
function Set-LabelStudioBootstrapPhase {
    param([object]$State, [string]$Phase, [string]$Path)
    $State.phase = $Phase
    Write-LabelStudioPrivateJson -Path $Path -Value $State
}
function Assert-LabelStudioServiceOwnership {
    param([object]$Session, [object]$Lock, [object]$State)
}
function Assert-LabelStudioApiHealth {}
function Invoke-LabelStudioApi {
    param([string]$Method, [string]$Path, [System.Collections.IDictionary]$Headers, [object]$Body)

    if ($Path -ceq '/api/current-user/whoami') {
        if ([string]$Headers.Authorization -like 'Token *') {
            $script:configEvents.Add('legacy-whoami')
            $email = $script:configLegacyEmail
            $userId = $script:configLegacyUserId
            $organizationId = $script:configLegacyOrganizationId
        } else {
            $script:configEvents.Add('bearer-whoami')
            $email = $script:configBearerEmail
            $userId = $script:configBearerUserId
            $organizationId = $script:configBearerOrganizationId
        }
        return [pscustomobject]@{ StatusCode = 200; Body = [pscustomobject]@{
            id = $userId
            active_organization = $organizationId
            email = $email
        } }
    }
    if ($Method -ceq 'GET' -and $Path -ceq '/api/token/') {
        return [pscustomobject]@{ StatusCode = 200; Body = [object[]]::new(0) }
    }
    if ($Method -ceq 'POST' -and $Path -ceq '/api/token/') {
        $script:configPatPosts++
        $script:configEvents.Add('pat-post')
        return [pscustomobject]@{ StatusCode = 201; Body = [pscustomobject]@{ token = 'synthetic-pat' } }
    }
    if ($Method -ceq 'POST' -and $Path -ceq '/api/token/refresh/') {
        $script:configEvents.Add('refresh')
        return [pscustomobject]@{ StatusCode = 200; Body = [pscustomobject]@{ access = 'synthetic-access' } }
    }
    if ($Method -ceq 'GET' -and $Path -ceq '/api/jwt/settings') {
        return [pscustomobject]@{
            StatusCode = 200
            Body = [pscustomobject]@{
                api_tokens_enabled = $true
                legacy_api_tokens_enabled = $script:configLegacyEnabled
            }
        }
    }
    if ($Method -ceq 'POST' -and $Path -ceq '/api/jwt/settings') {
        $script:configSettingsPosts++
        $script:configEvents.Add('settings-post')
        $script:configLegacyEnabled = $false
        return [pscustomobject]@{ StatusCode = 200; Body = [pscustomobject]@{ legacy_api_tokens_enabled = $false } }
    }
    throw "Unexpected synthetic Label Studio API request '$Method $Path'."
}
function Write-LabelStudioPlatformsConfig {
    param([object]$Paths, [string]$TokenFile)
    $script:configWrites++
    $script:configEvents.Add('platforms-write')
}
$script:removeBootstrapImplementation = (Get-Command Remove-LabelStudioBootstrapToken -CommandType Function).ScriptBlock
function Remove-LabelStudioBootstrapToken {
    param([object]$Paths)
    $script:configBootstrapRemovals++
    $script:configEvents.Add('bootstrap-remove')
    & $script:removeBootstrapImplementation -Paths $Paths
}

foreach ($phase in @('pat-created', 'configured')) {
    Reset-SyntheticLabelStudioConfiguration -Phase $phase -HasTokenFile $true -BearerEmail 'wrong-owner@localhost.invalid'
    $identityError = $null
    try {
        Invoke-LabelStudioApiConfiguration -Session $testStartSession -Lock $lock -Paths $script:configPaths | Out-Null
    } catch {
        $identityError = $_.Exception.Message
    }
    Assert-True ($identityError -ceq 'The Label Studio API identity does not match the saved local account.') "A wrong whoami email passed in phase '$phase'."
    Assert-True ($identityError -notmatch 'wrong-owner@|agent-owned@') "A whoami failure exposed account email in phase '$phase'."
    Assert-True ($script:configPatPosts -eq 0) "A saved PAT in phase '$phase' triggered another PAT POST."
    Assert-True ($script:configSettingsPosts -eq 0) "A wrong whoami identity in phase '$phase' changed JWT settings."
    Assert-True ($script:configWrites -eq 0) "A wrong whoami identity in phase '$phase' wrote platforms.json."
    Assert-True ($script:configBootstrapRemovals -eq 0) "A wrong whoami identity in phase '$phase' deleted bootstrap credentials."
    Assert-True (-not ($script:configEvents -contains 'account-write')) "A wrong whoami identity in phase '$phase' rewrote account.json."
}

Reset-SyntheticLabelStudioConfiguration -Phase 'configured' -HasTokenFile $true -BearerEmail 'agent-owned@localhost.invalid'
$script:configBearerUserId = [long]999
$identityError = $null
try {
    Invoke-LabelStudioApiConfiguration -Session $testStartSession -Lock $lock -Paths $script:configPaths | Out-Null
} catch {
    $identityError = $_.Exception.Message
}
Assert-True ($identityError -ceq 'The Label Studio API identity does not match the saved local account.') 'A PAT with a different user ID was accepted.'
Assert-True ($script:configSettingsPosts -eq 0 -and $script:configWrites -eq 0 -and $script:configBootstrapRemovals -eq 0) 'A PAT with a different user ID changed configuration or removed bootstrap credentials.'
Assert-True ($script:configPatPosts -eq 0) 'A PAT with a different user ID caused a new PAT POST.'

Reset-SyntheticLabelStudioConfiguration -Phase 'configured' -HasTokenFile $true -BearerEmail 'agent-owned@localhost.invalid'
$script:configBearerOrganizationId = [long]999
$identityError = $null
try {
    Invoke-LabelStudioApiConfiguration -Session $testStartSession -Lock $lock -Paths $script:configPaths | Out-Null
} catch {
    $identityError = $_.Exception.Message
}
Assert-True ($identityError -ceq 'The Label Studio API identity does not match the saved local account.') 'A PAT with a different active organization was accepted.'
Assert-True ($script:configSettingsPosts -eq 0 -and $script:configWrites -eq 0 -and $script:configBootstrapRemovals -eq 0) 'A PAT with a different active organization changed configuration or removed bootstrap credentials.'
Assert-True ($script:configPatPosts -eq 0) 'A PAT with a different active organization caused a new PAT POST.'

Reset-SyntheticLabelStudioConfiguration -Phase 'account-initialized' -HasTokenFile $false -BearerEmail 'agent-owned@localhost.invalid'
$script:configAccount.labelStudioUserId = $null
$script:configAccount.labelStudioActiveOrganizationId = $null
$script:configLegacyEnabled = $true
Invoke-LabelStudioApiConfiguration -Session $testStartSession -Lock $lock -Paths $script:configPaths | Out-Null
$accountBindingWriteIndex = $script:configEvents.IndexOf('account-write')
$patPostIndex = $script:configEvents.IndexOf('pat-post')
$bearerWhoAmIIndex = $script:configEvents.IndexOf('bearer-whoami')
$settingsPostIndex = $script:configEvents.IndexOf('settings-post')
$platformsWriteIndex = $script:configEvents.IndexOf('platforms-write')
$bootstrapRemoveIndex = $script:configEvents.IndexOf('bootstrap-remove')
Assert-True ($script:configAccount.labelStudioUserId -eq 101) 'The verified account user ID was not persisted.'
Assert-True ($script:configAccount.labelStudioActiveOrganizationId -eq 202) 'The verified active organization ID was not persisted.'
Assert-True ($null -eq $script:configAccount.bootstrapToken) 'Bootstrap-token removal discarded the account identity binding or retained the token.'
Assert-True ($script:configPatPosts -eq 1 -and $script:configSettingsPosts -eq 1) 'A valid account did not complete PAT creation and legacy-token disabling.'
Assert-True ($script:configWrites -eq 1 -and $script:configBootstrapRemovals -eq 1) 'A valid account did not complete config write and bootstrap-token removal.'
Assert-True ($accountBindingWriteIndex -ge 0 -and $accountBindingWriteIndex -lt $patPostIndex) 'The account identity binding was not persisted before PAT creation.'
Assert-True ($bearerWhoAmIIndex -ge 0 -and $bearerWhoAmIIndex -lt $settingsPostIndex -and $settingsPostIndex -lt $platformsWriteIndex -and $platformsWriteIndex -lt $bootstrapRemoveIndex) 'Account identity was not verified before settings/config changes and bootstrap-token removal.'

Write-Output 'Label Studio deployment policy tests passed.'
