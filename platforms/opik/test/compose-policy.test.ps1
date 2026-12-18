$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$scriptPath = Join-Path $root 'opik.ps1'
$tokens = $null
$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($scriptPath, [ref]$tokens, [ref]$parseErrors)
if ($parseErrors.Count -gt 0) { throw 'opik.ps1 has parser errors.' }
foreach ($name in @('Get-ExpectedLocalAlias', 'Assert-LockedImageDescriptor', 'Assert-ComposeConfig')) {
    $definitions = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -ceq $name }, $false))
    if ($definitions.Count -ne 1) { throw "Expected exactly one '$name' definition." }
    . ([scriptblock]::Create($definitions[0].Extent.Text))
}

$script:imageInspectCount = 0
$script:imageInspectResult = $null
function Get-DockerImageInfo {
    param([string[]]$DockerPrefix, [string]$Reference)
    $script:imageInspectCount += 1
    return $script:imageInspectResult
}

function New-TestComposeConfig {
    param([object]$PinnedLock)

    $serviceMap = [ordered]@{}
    foreach ($image in $PinnedLock.images) {
        foreach ($serviceName in $image.services) {
            $ports = @()
            if ($serviceName -ceq 'frontend') {
                $ports = @([pscustomobject]@{ host_ip = '127.0.0.1'; published = '5173'; target = 5173 })
            }
            $serviceMap[$serviceName] = [pscustomobject]@{
                image = "$($image.name)@$($image.indexDigest)"
                ports = $ports
                pull_policy = 'missing'
            }
        }
    }
    $volumeMap = [ordered]@{}
    foreach ($name in @('mysql', 'redis-data', 'clickhouse', 'clickhouse-server', 'clickhouse-config', 'zookeeper', 'minio-data')) {
        $volumeMap[$name] = [pscustomobject]@{ name = "personal-agent-opik_$name" }
    }
    return [pscustomobject]@{
        services = [pscustomobject]$serviceMap
        volumes = [pscustomobject]$volumeMap
    }
}

function Assert-Rejected {
    param([scriptblock]$Action, [string]$FailureMessage)
    $rejected = $false
    try { & $Action } catch { $rejected = $true }
    if (-not $rejected) { throw $FailureMessage }
}

$lock = Get-Content -LiteralPath (Join-Path $root 'upstream.lock.json') -Raw | ConvertFrom-Json
$actionSwitches = @($ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.SwitchStatementAst] }, $false))
if ($actionSwitches.Count -ne 1) { throw 'Expected one top-level action switch.' }
$localClauses = @($actionSwitches[0].Clauses | Where-Object { $_.Item1.Extent.Text -ceq "'start-local'" })
if ($localClauses.Count -ne 1) { throw 'Expected one start-local action branch.' }
$localBody = $localClauses[0].Item2.Extent.Text
foreach ($forbidden in @('$helperPath', 'Get-MissingLockedImages', 'curl.exe', 'crane')) {
    if ($localBody.Contains($forbidden)) { throw "start-local contains forbidden downloader/import call '$forbidden'." }
}
$missingGate = $localBody.IndexOf('$localState.missing.Count', [System.StringComparison]::Ordinal)
$startUp = $localBody.IndexOf('$startLocalUpArgs', [System.StringComparison]::Ordinal)
if ($missingGate -lt 0 -or $startUp -lt 0 -or $missingGate -gt $startUp -or
    -not $localBody.Contains("'--pull', 'never'")) {
    throw 'start-local does not gate Compose up on local digest availability with pull disabled.'
}

$config = New-TestComposeConfig $lock
Assert-ComposeConfig $config @() @() $lock
if ($script:imageInspectCount -ne 0) { throw 'Base locked references unexpectedly triggered alias inspection.' }

$wrongImageConfig = New-TestComposeConfig $lock
$wrongImageConfig.services.backend.image = 'ghcr.io/comet-ml/opik/opik-backend:latest'
Assert-Rejected { Assert-ComposeConfig $wrongImageConfig @() @() $lock } 'Unmapped backend image was accepted.'

$extraPortConfig = New-TestComposeConfig $lock
$extraPortConfig.services.frontend.ports += [pscustomobject]@{ host_ip = '127.0.0.1'; published = '8080'; target = 8080 }
Assert-Rejected { Assert-ComposeConfig $extraPortConfig @() @() $lock } 'An extra frontend port was accepted.'

$clickhouseInitImage = @($lock.images | Where-Object { $_.services -ccontains 'clickhouse-init' })[0]
$alias = Get-ExpectedLocalAlias $clickhouseInitImage $lock
$aliasConfig = New-TestComposeConfig $lock
$aliasConfig.services.'clickhouse-init'.image = $alias
$aliasConfig.services.'clickhouse-init'.pull_policy = 'never'
$import = [pscustomobject]@{
    name = $clickhouseInitImage.name
    indexDigest = $clickhouseInitImage.indexDigest
    linuxAmd64Digest = $clickhouseInitImage.linuxAmd64Digest
    alias = $alias
    services = $clickhouseInitImage.services
}
$script:imageInspectResult = [pscustomobject]@{
    Descriptor = [pscustomobject]@{ digest = $clickhouseInitImage.linuxAmd64Digest }
    Os = 'linux'
    Architecture = 'amd64'
}
Assert-ComposeConfig $aliasConfig @($import) @() $lock
$script:imageInspectResult.Descriptor.digest = 'sha256:0000000000000000000000000000000000000000000000000000000000000000'
Assert-Rejected { Assert-ComposeConfig $aliasConfig @($import) @() $lock } 'Alias with the wrong descriptor digest was accepted.'

Write-Output 'PASS: locked mapping, exact frontend binding, and local alias descriptor checks.'
