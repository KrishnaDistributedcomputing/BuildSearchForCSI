# CSI Agentic Workload API Data Model

This proxy exposes a versioned contract that agentic workload orchestrators can use to discover CSI data APIs, shape launch payloads, and hand off source-backed entity intelligence to downstream workflows.

```text
GET /api/agentic-workload-model
GET /api/agentic-workload-model?entity=SmartWorks&group=Harris%20Computer
```

The response includes:

- `modelVersion`: stable contract version for workflow consumers.
- `endpoints`: API actions agents can call to resolve entities, launch research, read cached dossiers, search evidence, inspect acquisition signals, and submit feedback.
- `schemas.workflowLaunchEnvelope`: the normalized payload shape for workflow launches.
- `schemas.extractRequest`: the POST body expected by `/api/extract`.
- `schemas.dossierCoreResponse`: the main response sections agents should consume from an entity dossier.
- `samples`: copy-ready launch envelope, `curl` calls, and a workflow event sample.

## Sample: Discover the Contract

```bash
curl -s "https://csi-proxy-ca-18145.azurewebsites.net/api/agentic-workload-model?entity=SmartWorks&group=Harris%20Computer"
```

## Sample: Launch Entity Research

```bash
curl -s -X POST "https://csi-proxy-ca-18145.azurewebsites.net/api/extract" \
  -H "Content-Type: application/json" \
  -d '{
    "entity": "SmartWorks",
    "platform": "Unknown / discovery required",
    "tone": "Executive business assessment",
    "notes": "Launch account-planning workflow after dossier returns. Validate ownership, products, AI impact, cloud signals, people, competitors, and sales actions.",
    "refresh": false
  }'
```

## Sample: Workflow Launch Envelope

```json
{
  "workloadType": "csi.entity-intelligence.workflow-launch",
  "modelVersion": "2026-06-30.v1",
  "correlationId": "wf-smartworks-20260630-001",
  "requestedAt": "2026-06-30T00:00:00.000Z",
  "intent": "research_entity",
  "priority": "normal",
  "subject": {
    "entityName": "SmartWorks",
    "operatingGroup": "Harris Computer",
    "parentChain": "Constellation Software > Harris Computer",
    "sourceSystem": "CSI Entity Intelligence",
    "confidence": "validate_with_sources"
  },
  "inputs": {
    "platform": "Unknown / discovery required",
    "tone": "Executive business assessment",
    "notes": "Launch an agentic research workflow for SmartWorks.",
    "refresh": false
  },
  "dataRequirements": [
    "entity_dossier",
    "business_unit_mapping",
    "official_products",
    "source_urls",
    "ai_impact",
    "sales_marketing_strategy",
    "missing_data"
  ],
  "launchActions": [
    {
      "actionId": "extract-entity-dossier",
      "method": "POST",
      "endpoint": "/api/extract",
      "body": {
        "entity": "SmartWorks",
        "platform": "Unknown / discovery required",
        "tone": "Executive business assessment",
        "notes": "",
        "refresh": false
      },
      "produces": ["entityDossier", "usage", "cache", "referenceStore"]
    },
    {
      "actionId": "lookup-entity-reference",
      "method": "GET",
      "endpoint": "/api/reference?type=entity&q=SmartWorks",
      "produces": ["referenceItems"]
    },
    {
      "actionId": "search-investor-documents",
      "method": "GET",
      "endpoint": "/api/investor-search?q=SmartWorks&top=5",
      "produces": ["investorEvidence"]
    }
  ],
  "workflowOutputs": {
    "recommendedNextStep": "Create CRM/account-planning task, assign owner, attach source-backed dossier, and queue missing-data validation.",
    "handoffTargets": ["account_planning", "technical_discovery", "data_quality_review"],
    "auditFields": ["correlationId", "modelVersion", "subject.entityName", "sources", "missingData", "usage"]
  }
}
```

## Agent Consumption Pattern

1. Call `/api/agentic-workload-model` at startup or before launching a workflow.
2. Resolve the target company with `/api/entity-suggestions?q={query}` when the entity name is uncertain.
3. Call `/api/dossier-cache?q={entity}&includeDossier=true` to reuse fresh research when available.
4. Call `/api/extract` with `refresh: true` only when cached evidence is stale or incomplete.
5. Store `sources`, `missingData`, `usage`, `cache`, and `referenceStore` with the workflow audit record.
6. Submit corrections to `/api/data-quality-feedback` when a workflow finds incorrect or stale data.