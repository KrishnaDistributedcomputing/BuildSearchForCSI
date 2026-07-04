# Azure Service Tagging

## Resource Group

`rg-csi-extractor-ca`

## Standard Tags

| Tag | Value | Purpose |
| --- | --- | --- |
| `Project` | `BuildSearchForCSI` | Groups the deployment for search, policy, and Cost Management. |
| `Application` | `CSI Entity Researcher` | Human-readable workload name. |
| `Environment` | `prod` | Identifies the deployed environment. |
| `Workload` | `entity-intelligence` | Functional workload grouping. |
| `CostCenter` | `csi-research` | Cost allocation bucket. |
| `ManagedBy` | `github-copilot` | Indicates automation/operational ownership for this tagging pass. |
| `Repository` | `BuildSearchForCSI` | Links cloud resources to source. |
| `Verification` | `service-inventory` | Marks resources included in service verification. |
| `LastVerified` | current UTC date | Shows when the tag pass last ran. |

## Tagged Services

| Resource | Type | Verification reason |
| --- | --- | --- |
| `csiwebca18145` | Storage account | Static website host and storage-backed data plane. |
| `asp-csi-ca-18145` | App Service Plan | Compute plan cost anchor. |
| `csi-proxy-ca-18145` | App Service | API proxy runtime. |
| `srch-csi-ca-18145` | Azure AI Search | Search cost and evidence retrieval dependency. |
| `csiwebca18145-1d2e98e9-fe2a-4933-a6dd-59ea5640e235` | Event Grid system topic | Platform-created event integration resource. |

## Apply Tags

```powershell
.\tag-azure-services-ca.ps1
```

The script uses `az tag update --operation Merge`, so existing resource-specific tags are preserved.

## Verify Tags

```powershell
az resource list --resource-group rg-csi-extractor-ca --query "[].{name:name,type:type,tags:tags}" -o table
```

## Cost Management Grouping

In Azure Cost Management, filter or group by:

- `Tag: Project = BuildSearchForCSI`
- `Tag: Application = CSI Entity Researcher`
- `Tag: Environment = prod`
- `Tag: CostCenter = csi-research`

Use `Service name`, `Resource group`, and `Resource` as secondary groupings when reconciling the static cost dashboard with billed Azure cost.
