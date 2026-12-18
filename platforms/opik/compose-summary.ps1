# Produces a non-sensitive whitelist summary of the resolved Compose configuration.
function Get-PersonalOpikComposeSummary {
    param([Parameter(Mandatory)][object]$Config)

    $services = [System.Collections.Generic.List[object]]::new()
    foreach ($service in ($Config.services.PSObject.Properties | Sort-Object Name)) {
        $ports = [System.Collections.Generic.List[string]]::new()
        if ($null -ne $service.Value.ports) {
            foreach ($port in $service.Value.ports) {
                if ($null -ne $port.host_ip -and $null -ne $port.published) {
                    $ports.Add("$($port.host_ip):$($port.published)->$($port.target)")
                } elseif ($null -ne $port.target) {
                    $ports.Add("container:$($port.target)")
                }
            }
        }
        $services.Add([pscustomobject]@{
            name = $service.Name
            image = $service.Value.image
            ports = $ports.ToArray()
        })
    }

    $volumeNames = @($Config.volumes.PSObject.Properties.Name | Sort-Object)
    return [pscustomobject]@{
        project = 'personal-agent-opik'
        services = $services.ToArray()
        volumes = $volumeNames
    }
}
