# CSI Entity Researcher Detailed Specification

## 1. Purpose

CSI Entity Researcher provides a browser-based research portal and API proxy for source-backed intelligence on Constellation Software Inc. entities, operating groups, vertical markets, acquisitions, leaders, investor evidence, relationship graphs, market maps, and workflow handoff payloads.

The system is optimized for:

- Entity and company discovery.
- Evidence-backed dossier generation.
- Bulk CSV research and asynchronous browser-side enrichment queues.
- CRM-ready sales handoff exports.
- Relationship graph and market-map views for directory intelligence.
- CSI operating-group and vertical-market browsing.
- Acquisition/news scan triage.
- Agentic workflow launch contracts.
- Data-quality corrections and administrative review.
- Operational, usage, and Azure cost visibility.

## 2. Product Scope

### In Scope

- Static HTML UI hosted by Azure Storage static website.
- Node.js proxy hosted on Azure App Service.
- Azure AI Search backed evidence retrieval.
- Azure Table/Blob backed reference/cache operations when configured.
- Static route aliases for clean URLs on Azure Storage static website.
- Public read-only dashboards for portfolio and cost visibility.
- Resource tagging for service verification and cost management.

### Out of Scope

- Browser-side secret storage.
- Full identity/access management for public static pages.
- Billing ingestion from Azure Cost Management directly in the browser.
- Replacing Azure Cost Management or Microsoft Cost Analysis.

## 3. Architecture

```mermaid
flowchart LR
  User[Browser user] --> Static[Azure Storage static website\ncsiwebca18145]
  Static --> Routes[static-routes.js\nclean-route mapping]
  Static --> Proxy[Azure App Service proxy\ncsi-proxy-ca-18145]
  Proxy --> Search[Azure AI Search\nsrch-csi-ca-18145]
  Proxy --> Tables[Azure Table Storage\nreference/cache tables]
  Proxy --> Blobs[Azure Blob Storage\ndossier/evidence artifacts]
  Proxy --> Agents[Azure AI Agents / model services]
  Proxy --> External[Public evidence and document sources]
```

## 4. Azure Deployment Model

| Resource | Type | SKU / capacity | Role |
| --- | --- | --- | --- |
| `csiwebca18145` | `Microsoft.Storage/storageAccounts` | `Standard_LRS`, Hot, StorageV2 | Static website host and storage-backed data plane. |
| `csi-proxy-ca-18145` | `Microsoft.Web/sites` | Linux App Service | API proxy and orchestration surface. |
| `asp-csi-ca-18145` | `Microsoft.Web/serverFarms` | Free F1, capacity 1 | Compute plan for the proxy. |
| `srch-csi-ca-18145` | `Microsoft.Search/searchServices` | Basic, 1 replica, 1 partition | Investor/grounding evidence search. |
| `csiwebca18145-1d2e98e9-fe2a-4933-a6dd-59ea5640e235` | `Microsoft.EventGrid/systemTopics` | Platform-managed | Storage event integration topic. |

## 5. Static Website

### Source

The deployable static site lives in `deploy/`.

### Route Mapping

Azure Storage static websites do not support server-side rewrites. Clean routes are handled by uploading both direct alias blobs and `alias/index.html` redirect pages in `deploy-static-ca.ps1`, then normalizing browser links in `deploy/assets/static-routes.js`.

Required clean routes:

| Clean route | File |
| --- | --- |
| `/portal` | `index.html` |
| `/bulk` | `bulk-research.html` |
| `/scan` | `acquisitions.html` |
| `/markets` | `vertical_market.html` |
| `/dashboard` | `grafana-dashboard.html` |
| `/costs` | `cost-analysis.html` |
| `/agentic` | `agentic-workload-api.html` |
| `/admin` | `admin.html` |
| `/workflow` | `extraction-workflow.html` |
| `/flow` | `solution.html` |
| `/people` | `leadership.html` |
| `/lessons` | `lessons.html` |
| `/usage` | `token-usage.html` |
| `/help` | `help.html` |

### Health Requirements

A healthy static deployment must satisfy:

- Storage account `publicNetworkAccess=Enabled`.
- Storage account network `defaultAction=Allow`.
- Static website hosting enabled.
- Index document is `index.html`.
- 404 document is `index.html`.
- `$web/index.html` exists.
- Required clean-route aliases exist.
- Public route responses are HTTP 200 and do not contain `WebContentNotFound`.

## 6. Proxy API

### Runtime

- Runtime: Node.js 20 or newer.
- Entry point: `proxy-app/server.js`.
- Start command: `npm start` from `proxy-app/`.

### Core APIs

| Method | Route | Contract |
| --- | --- | --- |
| `GET` | `/healthz` | Returns proxy status and enabled enhancement mode. |
| `GET` | `/api/usage` | Returns in-memory request, token, and estimated model usage. |
| `POST` | `/api/extract` | Requires `entity`; optional `platform`, `tone`, `notes`, `refresh`; returns grounded entity dossier. |
| `GET` | `/api/agentic-workload-model` | Returns API discovery metadata, schemas, workflow launch envelope, and curl samples. |
| `GET` | `/api/entity-suggestions?q={query}` | Returns candidate canonical entity names. |
| `GET` | `/api/dossier-cache?q={entity}` | Returns cached dossier metadata; optional full dossier when `includeDossier=true`. |
| `GET` | `/api/reference?type={type}&q={query}` | Returns deterministic reference records. |
| `GET` | `/api/investor-search?q={query}` | Returns indexed investor evidence snippets. |
| `GET` | `/api/vertical-markets` | Returns operating groups, market counts, jurisdictions, subsidiaries, and market slices. |
| `GET` | `/api/csi-acquisition-intelligence` | Returns acquisition scan intelligence. |
| `POST` | `/api/data-quality-feedback` | Records data-quality corrections. |

## 7. Data Model Summary

### Entity Dossier

A dossier should include:

- Entity name and aliases.
- Parent/operating-group context.
- Business description.
- Products/platforms.
- Industry and vertical-market mapping.
- AI impact and modernization signals.
- Sales and marketing strategy.
- Competitors.
- People/leadership signals.
- Source URLs and evidence snippets.
- Missing-data section.
- Usage/cache metadata.

### Bulk Research

Bulk research must allow a user to paste or upload CSV/newline input, queue multiple entity dossier requests against `/api/extract`, show per-row status, and export successful rows as CRM-ready CSV records. The browser worker queue should cap concurrency to avoid overwhelming the proxy.

### CRM Handoff

CRM handoff exports must include account description, parent chain, buying triggers, AI opportunity, outreach angle, and verified links. Exports should be available from both the single-entity dossier page and the bulk research page.

### Relationship Graph

The entity dossier page must expose relationship graph sections for parent/operating group, subsidiary or entity, executives, products, markets, competitors, acquisitions when available, and source documents. The graph is rendered from the returned dossier and deterministic context rather than requiring a separate graph service.

### Market Map

The vertical-market page must group visible companies by vertical and summarize operating groups, geography, inferred product type, and estimated opportunity. The opportunity score is a directional prioritization signal derived from row count, group spread, and geography spread.

### Agentic Workflow Envelope

The agentic workflow model must include:

- `workloadType`.
- `modelVersion`.
- `correlationId`.
- `requestedAt`.
- `intent`.
- `subject`.
- `inputs`.
- `dataRequirements`.
- `launchActions`.
- `workflowOutputs`.

## 8. Cost Management Requirements

All Azure resources must carry merge-safe cost and verification tags:

| Tag | Purpose |
| --- | --- |
| `Project` | Groups all resources for this codebase. |
| `Application` | Identifies the application/workload. |
| `Environment` | Supports prod/dev/test segmentation. |
| `Workload` | Identifies the functional workload. |
| `CostCenter` | Supports chargeback/showback. |
| `ManagedBy` | Identifies operational owner/tooling. |
| `Repository` | Links resources to source control. |
| `LastVerified` | Records last tagging verification date. |
| `Verification` | Marks resources included in service verification. |

## 9. Cost Dashboard Requirements

The static cost dashboard at `/costs` must show:

- Monthly estimated run rate by Azure service.
- Cost drivers by SKU/capacity.
- Optimization recommendations.
- Required tags for Azure Cost Management grouping.
- Service verification table.
- Token/API usage context from `/api/usage` when reachable.

The browser dashboard must not require Azure credentials. Actual billed values should be pulled from Azure Cost Management using tags and then copied/exported for operational review.

## 10. Operations

### Static Publish

```powershell
.\deploy-static-ca.ps1
```

### Static Repair

```powershell
.\repair-static-ca.ps1
```

### Azure Resource Tagging

```powershell
.\tag-azure-services-ca.ps1
```

### Static Website Protection Lock

After static website routes are healthy, the storage account should carry the `static-website-network-guard` ReadOnly management lock. This prevents accidental control-plane changes to public network access and firewall defaults, which previously caused Azure Storage static website `WebContentNotFound` responses for clean routes such as `/portal`.

```powershell
.\protect-static-site-ca.ps1
```

For intentional storage account setting changes, remove the lock first, make the change, run `repair-static-ca.ps1`, and then re-apply the lock.

```powershell
.\protect-static-site-ca.ps1 -Remove
```

### Local Proxy

```powershell
cd proxy-app
npm install
npm start
```

## 11. Acceptance Criteria

- GitHub repository exists and contains all non-secret source files.
- `config.js` and local secrets are not committed.
- Azure resources in `rg-csi-extractor-ca` have the standard tags.
- Static website root and clean routes return HTTP 200 without Azure `WebContentNotFound`.
- Static website storage account has the `static-website-network-guard` ReadOnly management lock after deployment verification.
- `/bulk` renders the bulk upload/research workflow and can export CRM-ready rows.
- `/portal` exposes CRM export and relationship graph sections on rendered dossiers.
- `/markets` renders a market map from vertical-market data.
- `/costs` renders a detailed Azure service cost dashboard.
- Documentation covers architecture, deployment, operations, API surface, tags, and cost analysis.
