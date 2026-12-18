$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\compose-summary.ps1')

$config = [pscustomobject]@{
    services = [pscustomobject]@{
        backend = [pscustomobject]@{
            image = 'ghcr.io/comet-ml/opik/opik-backend:2.3.9@sha256:locked'
            ports = @()
            environment = [pscustomobject]@{
                MINIO_ROOT_PASSWORD = 'TEST_ONLY_SECRET_SENTINEL'
                HF_TOKEN = 'TEST_ONLY_HF_SENTINEL'
            }
        }
        frontend = [pscustomobject]@{
            image = 'ghcr.io/comet-ml/opik/opik-frontend:2.3.9@sha256:locked'
            ports = @([pscustomobject]@{
                host_ip = '127.0.0.1'
                published = '5173'
                target = 5173
            })
            environment = [pscustomobject]@{ MINIO_ROOT_PASSWORD = 'TEST_ONLY_SECRET_SENTINEL' }
        }
    }
    volumes = [pscustomobject]@{
        mysql = [pscustomobject]@{ name = 'personal-agent-opik_mysql' }
        'redis-data' = [pscustomobject]@{ name = 'personal-agent-opik_redis-data' }
    }
}

$summary = Get-PersonalOpikComposeSummary $config
$serialized = ConvertTo-Json -InputObject $summary -Depth 6
if ($serialized.Contains('TEST_ONLY_SECRET_SENTINEL') -or $serialized.Contains('TEST_ONLY_HF_SENTINEL')) {
    throw 'Compose summary contains a value outside its whitelist.'
}
if (-not $serialized.Contains('personal-agent-opik') -or -not $serialized.Contains('127.0.0.1:5173->5173')) {
    throw 'Compose summary omitted an expected project, volume, or published port.'
}
if ($serialized.Contains('environment')) { throw 'Compose summary includes an environment field.' }
Write-Output 'PASS: synthetic Compose summary contains only the intended whitelist.'
