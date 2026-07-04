# Azure Cost Analysis

## Current Deployment Cost Posture

| Service | Resource | SKU / capacity | Cost posture | Main cost drivers |
| --- | --- | --- | --- | --- |
| Azure App Service Plan | `asp-csi-ca-18145` | Free F1, capacity 1 | No compute charge for the current plan tier, subject to Free tier limits. | Tier upgrades, always-on requirements, CPU/memory needs, scale-out. |
| Azure App Service | `csi-proxy-ca-18145` | Linux app on F1 plan | App runtime cost is anchored to the App Service Plan. | Plan tier, outbound bandwidth, logging, deployment slots if added. |
| Azure AI Search | `srch-csi-ca-18145` | Basic, 1 replica, 1 partition | Primary recurring paid service in this deployment. | Replica count, partition count, SKU tier, index volume, document enrichment. |
| Azure Storage | `csiwebca18145` | Standard LRS Hot | Low baseline cost, grows with stored data, transactions, and egress. | Blob/table volume, read/write transactions, static website egress, redundancy tier. |
| Event Grid system topic | `csiwebca18145-1d2e98e9-fe2a-4933-a6dd-59ea5640e235` | Platform-managed system topic | Usually small unless event volume grows. | Operations/events published and delivered. |

## Dashboard

The static cost dashboard is available at `/costs` after deployment and implemented in `deploy/cost-analysis.html`.

It tracks:

- Estimated monthly run rate by Azure service.
- SKU/capacity drivers.
- Optimization actions.
- Resource tags needed for Azure Cost Management verification.
- Live proxy usage context from `/api/usage` when the API is reachable.

## Estimated Monthly Model

The dashboard uses a conservative default model so it can render without Azure credentials:

| Category | Estimate basis |
| --- | --- |
| App Service Plan | F1 Free = estimated `$0.00` compute plan charge. |
| Web App | Included in App Service Plan estimate. |
| Azure AI Search | Basic, 1 replica, 1 partition = largest expected fixed monthly driver. |
| Storage static website/data | Standard LRS Hot, low GB and transaction baseline. |
| Event Grid | Low-volume event estimate. |

Actual billing should be reconciled in Azure Cost Management because pricing varies by region, discounts, reservation/commitment status, included meters, and current usage.

## Actual Cost Query Guidance

Use Azure Cost Management grouped by tags after running `tag-azure-services-ca.ps1`.

Recommended portal workflow:

1. Open Azure Portal.
2. Go to Cost Management + Billing.
3. Scope to the subscription or resource group.
4. Filter `Resource group = rg-csi-extractor-ca`.
5. Group by `Service name`.
6. Add tag filters for `Project=BuildSearchForCSI` and `Environment=prod`.
7. Export daily or monthly costs to CSV.

Recommended dimensions:

- Service name.
- Resource group.
- Resource.
- Meter category.
- Tag: `Project`.
- Tag: `Application`.
- Tag: `Environment`.
- Tag: `CostCenter`.

## Optimization Checklist

| Area | Action | Trigger |
| --- | --- | --- |
| Azure AI Search | Keep Basic at 1 replica/1 partition until query/indexing load requires scale. | Sustained latency or index capacity pressure. |
| Azure AI Search | Remove stale indexes and documents. | Monthly cost review or large ingestion runs. |
| Storage | Keep static website account on Standard LRS unless availability requirements change. | Compliance or availability requirement changes. |
| Storage | Apply lifecycle rules for old generated artifacts if blob volume grows. | Storage growth exceeds expected baseline. |
| App Service | Stay on F1 only for demos/light usage; move to Basic/Premium when reliability requires always-on. | Cold starts, CPU throttling, custom domain/TLS, or production SLA requirements. |
| Logs | Cap verbose logs and remove stale deployment logs. | Log volume grows or storage costs rise. |
| AI/model usage | Use cache hits before refresh extraction. | Rising `/api/usage` token estimate. |

## Verification Commands

```powershell
az resource list --resource-group rg-csi-extractor-ca --query "[].{name:name,type:type,tags:tags}" -o table
az appservice plan show --resource-group rg-csi-extractor-ca --name asp-csi-ca-18145 --query "{name:name,sku:sku}" -o json
az search service show --resource-group rg-csi-extractor-ca --name srch-csi-ca-18145 --query "{name:name,sku:sku,replicaCount:replicaCount,partitionCount:partitionCount}" -o json
az storage account show --resource-group rg-csi-extractor-ca --name csiwebca18145 --query "{name:name,sku:sku,accessTier:accessTier,publicNetworkAccess:publicNetworkAccess}" -o json
```
