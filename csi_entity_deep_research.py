#!/usr/bin/env python3
"""
Build a citation-backed public-source registry of Constellation Software Inc.
(CSI), its operating groups, controlled/related entities, and publicly disclosed
portfolio companies.

The script uses the OpenAI Responses API with hosted web search. It performs:

1. A top-level CSI corporate-structure discovery pass.
2. One portfolio-discovery pass per current operating group.
3. Local normalization, de-duplication, provenance aggregation, and export.

"Allied entity" is used here as a research term, not a legal classification.
The script classifies each relationship precisely (for example: operating
 group, controlled subsidiary, majority-owned public subsidiary, portfolio
company, associate/equity investment, brand, announced acquisition, or former
entity). It excludes customers, suppliers, generic partners, unrelated board
memberships, and name lookalikes.

Public disclosure can never guarantee a complete legal-subsidiary register.
Accordingly, the output includes coverage status, evidence, confidence, and
unresolved gaps rather than claiming certainty unsupported by sources.

Prerequisites:
    python -m pip install --upgrade openai

Authentication:
    macOS/Linux:
        export OPENAI_API_KEY="your_api_key"

    Windows PowerShell:
        $env:OPENAI_API_KEY="your_api_key"

Run the full CSI ecosystem collection:
    python csi_entity_deep_research.py

Run only the top-level corporate map:
    python csi_entity_deep_research.py --scope core

Run selected operating groups:
    python csi_entity_deep_research.py --group Harris --group Volaris

Important cost note:
    The default "full" scope can launch one long-running research job for the
    CSI parent plus one for each current operating group. Review your OpenAI API
    pricing, usage limits, and project budget before running it.

Environment variables:
    OPENAI_RESEARCH_MODEL=gpt-5.5
    OPENAI_REASONING_EFFORT=high
    OPENAI_MAX_TOOL_CALLS_PER_JOB=35
    OPENAI_WEB_TOKEN_BUDGET=default       # default | unlimited
    OPENAI_MAX_OUTPUT_TOKENS=70000
    OPENAI_POLL_SECONDS=10
    OPENAI_MAX_WAIT_SECONDS=7200
    CSI_RESEARCH_SCOPE=full               # core | portfolio | full
    CSI_MAX_ENTITIES_PER_GROUP=300
    CSI_OUTPUT_DIR=./csi_research_output
    CSI_RUN_ID=<optional stable run folder name>
    CSI_APP_DATASET_PATH=./proxy-app/data/csi_entity_registry.json
    OPENAI_KEYVAULT_NAME=<optional Azure Key Vault name>
    OPENAI_KEYVAULT_SECRET_NAME=OPENAI-API-KEY
"""

from __future__ import annotations

import argparse
import csv
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import unicodedata
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import urlparse

from openai import OpenAI


ROOT_ENTITY = "Constellation Software Inc."
ROOT_URL = "https://www.csisoftware.com/"
ROOT_DOMAIN = "csisoftware.com"

# These are discovery seeds, not immutable facts. The core research pass must
# revalidate the current operating-group list from CSI's official sources.
SEED_OPERATING_GROUPS: list[dict[str, str]] = [
    {
        "name": "Harris",
        "official_website": "https://www.harriscomputer.com/",
        "official_domain": "harriscomputer.com",
    },
    {
        "name": "Volaris",
        "official_website": "https://www.volarisgroup.com/",
        "official_domain": "volarisgroup.com",
    },
    {
        "name": "Jonas Software",
        "official_website": "https://www.jonassoftware.com/",
        "official_domain": "jonassoftware.com",
    },
    {
        "name": "Topicus.com",
        "official_website": "https://www.topicus.com/",
        "official_domain": "topicus.com",
    },
    {
        "name": "Perseus",
        "official_website": "https://www.csiperseus.com/",
        "official_domain": "csiperseus.com",
    },
    {
        "name": "Vela Software",
        "official_website": "https://www.velasoftwaregroup.com/",
        "official_domain": "velasoftwaregroup.com",
    },
    {
        "name": "Lumine Group",
        "official_website": "https://www.luminegroup.com/",
        "official_domain": "luminegroup.com",
    },
    {
        "name": "Modaxo",
        "official_website": "https://www.modaxo.com/",
        "official_domain": "modaxo.com",
    },
    {
        "name": "Andromeda",
        "official_website": "https://www.csiandromeda.com/",
        "official_domain": "csiandromeda.com",
    },
]

CORE_ALLOWED_DOMAINS = [
    ROOT_DOMAIN,
    "harriscomputer.com",
    "volarisgroup.com",
    "jonassoftware.com",
    "topicus.com",
    "csiperseus.com",
    "velasoftwaregroup.com",
    "luminegroup.com",
    "modaxo.com",
    "csiandromeda.com",
    "csiesg.com",
    "sedarplus.ca",
    "sec.gov",
    "tsx.com",
]

BLOCKED_RESEARCH_DOMAINS = [
    "wikipedia.org",
    "linkedin.com",
    "facebook.com",
    "instagram.com",
    "x.com",
    "twitter.com",
    "reddit.com",
    "quora.com",
    "crunchbase.com",
    "pitchbook.com",
    "zoominfo.com",
    "rocketreach.co",
    "signalhire.com",
    "theorg.com",
    "owler.com",
]

ENTITY_TYPE_VALUES = [
    "root_parent",
    "operating_group",
    "public_subsidiary",
    "private_subsidiary",
    "portfolio_company",
    "division",
    "business_unit",
    "acquisition_platform",
    "brand",
    "associate",
    "equity_investment",
    "joint_venture",
    "announced_acquisition",
    "former_entity",
    "other",
]

RELATIONSHIP_VALUES = [
    "ultimate_parent",
    "operating_group_of",
    "wholly_owned_by",
    "controlled_by",
    "majority_owned_by",
    "minority_owned_by",
    "equity_accounted_associate_of",
    "portfolio_company_of",
    "division_of",
    "business_unit_of",
    "brand_of",
    "acquisition_platform_of",
    "joint_venture_with",
    "announced_to_be_acquired_by",
    "formerly_owned_by",
    "other",
    "unverified",
]

STATUS_VALUES = [
    "current",
    "announced_pending",
    "acquired_integrating",
    "former",
    "uncertain",
]

CONFIDENCE_VALUES = ["high", "medium", "low"]

SOURCE_TIER_VALUES = [
    "csi_first_party",
    "operating_group_first_party",
    "entity_first_party",
    "regulatory_filing",
    "stock_exchange",
    "government_registry",
    "reputable_news",
    "other",
]

COVERAGE_VALUES = [
    "complete_public_index",
    "substantial_but_not_guaranteed",
    "partial",
    "limit_reached",
    "no_public_index",
    "unavailable",
]


@dataclass(frozen=True)
class Config:
    model: str
    reasoning_effort: str
    max_tool_calls_per_job: int
    web_token_budget: str
    max_output_tokens: int
    poll_seconds: int
    max_wait_seconds: int
    scope: str
    max_entities_per_group: int
    output_root: Path
    run_id: str
    app_dataset_path: Path
    requested_groups: tuple[str, ...]
    dry_run: bool

    @property
    def run_dir(self) -> Path:
        return self.output_root / self.run_id

    @property
    def raw_dir(self) -> Path:
        return self.run_dir / "raw"

    @property
    def parsed_dir(self) -> Path:
        return self.run_dir / "parsed"


# ---------------------------------------------------------------------------
# JSON schemas for Structured Outputs
# ---------------------------------------------------------------------------


def nullable_string(description: str = "") -> dict[str, Any]:
    schema: dict[str, Any] = {"type": ["string", "null"]}
    if description:
        schema["description"] = description
    return schema


def evidence_schema() -> dict[str, Any]:
    return {
        "type": "object",
        "properties": {
            "url": {"type": "string"},
            "title": {"type": "string"},
            "publisher": {"type": "string"},
            "published_or_updated_date": nullable_string(),
            "source_tier": {"type": "string", "enum": SOURCE_TIER_VALUES},
            "evidence_summary": {"type": "string"},
        },
        "required": [
            "url",
            "title",
            "publisher",
            "published_or_updated_date",
            "source_tier",
            "evidence_summary",
        ],
        "additionalProperties": False,
    }


def public_listing_schema() -> dict[str, Any]:
    return {
        "type": "object",
        "properties": {
            "is_publicly_listed": {"type": "boolean"},
            "exchange": nullable_string(),
            "ticker": nullable_string(),
        },
        "required": ["is_publicly_listed", "exchange", "ticker"],
        "additionalProperties": False,
    }


def entity_schema(include_intelligence: bool) -> dict[str, Any]:
    properties: dict[str, Any] = {
        "canonical_name": {"type": "string"},
        "legal_name": nullable_string(),
        "aliases": {"type": "array", "items": {"type": "string"}},
        "entity_type": {"type": "string", "enum": ENTITY_TYPE_VALUES},
        "status": {"type": "string", "enum": STATUS_VALUES},
        "relationship_to_csi": {
            "type": "string",
            "enum": RELATIONSHIP_VALUES,
        },
        "direct_parent": nullable_string(),
        "operating_group": nullable_string(),
        "ownership_percent": {"type": ["number", "null"]},
        "ownership_basis": nullable_string(),
        "ownership_as_of": nullable_string(),
        "official_website": nullable_string(),
        "official_domain": nullable_string(),
        "headquarters": nullable_string(),
        "geographic_presence": {
            "type": "array",
            "items": {"type": "string"},
        },
        "vertical_markets": {"type": "array", "items": {"type": "string"}},
        "business_summary": nullable_string(),
        "acquisition_or_formation_date": nullable_string(),
        "public_listing": public_listing_schema(),
        "relationship_summary": {"type": "string"},
        "evidence": {"type": "array", "items": evidence_schema()},
        "confidence": {"type": "string", "enum": CONFIDENCE_VALUES},
        "ambiguities": {"type": "array", "items": {"type": "string"}},
    }

    if include_intelligence:
        properties.update(
            {
                "products_and_services": {
                    "type": "array",
                    "items": {"type": "string"},
                },
                "technology_cloud_and_migration_signals": {
                    "type": "array",
                    "items": {"type": "string"},
                },
                "strategic_signals": {
                    "type": "array",
                    "items": {"type": "string"},
                },
            }
        )

    return {
        "type": "object",
        "properties": properties,
        "required": list(properties.keys()),
        "additionalProperties": False,
    }


def core_result_schema(include_intelligence: bool) -> dict[str, Any]:
    entity = entity_schema(include_intelligence)
    return {
        "type": "object",
        "properties": {
            "as_of_date": {"type": "string"},
            "root_entity": entity,
            "operating_groups": {"type": "array", "items": entity},
            "core_allied_entities": {"type": "array", "items": entity},
            "excluded_or_ambiguous_entities": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string"},
                        "reason": {"type": "string"},
                        "evidence": {"type": "array", "items": evidence_schema()},
                    },
                    "required": ["name", "reason", "evidence"],
                    "additionalProperties": False,
                },
            },
            "coverage": {
                "type": "object",
                "properties": {
                    "coverage_status": {
                        "type": "string",
                        "enum": COVERAGE_VALUES,
                    },
                    "official_pages_reviewed": {
                        "type": "array",
                        "items": {"type": "string"},
                    },
                    "limitations": {
                        "type": "array",
                        "items": {"type": "string"},
                    },
                    "unresolved_questions": {
                        "type": "array",
                        "items": {"type": "string"},
                    },
                },
                "required": [
                    "coverage_status",
                    "official_pages_reviewed",
                    "limitations",
                    "unresolved_questions",
                ],
                "additionalProperties": False,
            },
        },
        "required": [
            "as_of_date",
            "root_entity",
            "operating_groups",
            "core_allied_entities",
            "excluded_or_ambiguous_entities",
            "coverage",
        ],
        "additionalProperties": False,
    }


def group_result_schema(include_intelligence: bool) -> dict[str, Any]:
    entity = entity_schema(include_intelligence)
    return {
        "type": "object",
        "properties": {
            "as_of_date": {"type": "string"},
            "operating_group": entity,
            "portfolio_entities": {"type": "array", "items": entity},
            "unverified_candidates": {
                "type": "array",
                "items": {
                    "type": "object",
                    "properties": {
                        "name": {"type": "string"},
                        "possible_relationship": {"type": "string"},
                        "reason_not_verified": {"type": "string"},
                        "evidence": {"type": "array", "items": evidence_schema()},
                    },
                    "required": [
                        "name",
                        "possible_relationship",
                        "reason_not_verified",
                        "evidence",
                    ],
                    "additionalProperties": False,
                },
            },
            "coverage": {
                "type": "object",
                "properties": {
                    "coverage_status": {
                        "type": "string",
                        "enum": COVERAGE_VALUES,
                    },
                    "reported_portfolio_count": nullable_string(),
                    "records_returned": {"type": "integer"},
                    "official_pages_reviewed": {
                        "type": "array",
                        "items": {"type": "string"},
                    },
                    "limitations": {
                        "type": "array",
                        "items": {"type": "string"},
                    },
                    "recommended_follow_up_queries": {
                        "type": "array",
                        "items": {"type": "string"},
                    },
                },
                "required": [
                    "coverage_status",
                    "reported_portfolio_count",
                    "records_returned",
                    "official_pages_reviewed",
                    "limitations",
                    "recommended_follow_up_queries",
                ],
                "additionalProperties": False,
            },
        },
        "required": [
            "as_of_date",
            "operating_group",
            "portfolio_entities",
            "unverified_candidates",
            "coverage",
        ],
        "additionalProperties": False,
    }


# ---------------------------------------------------------------------------
# Prompt construction
# ---------------------------------------------------------------------------


def scope_guidance(scope: str) -> str:
    if scope == "full":
        return """
For each entity, also collect concise public evidence about:
- principal products or services;
- technology, hosting, cloud, SaaS, data-centre, modernization, migration,
  platform, or architecture signals;
- material strategic signals such as acquisitions, divestitures, rebranding,
  expansion, or public-market events.

Do not infer a cloud provider, technical stack, migration program, customer,
contract, security posture, or workload characteristic without explicit public
evidence. Keep each signal short and source-grounded.
""".strip()

    return """
Keep entity descriptions concise. Focus on corporate relationships, portfolio
membership, ownership, vertical market, official website, and provenance.
""".strip()


def build_core_prompt(config: Config) -> str:
    today = datetime.now(timezone.utc).date().isoformat()
    seed_text = "\n".join(
        f"- {item['name']}: {item['official_website']}" for item in SEED_OPERATING_GROUPS
    )

    return f"""
Outcome: create a current, evidence-backed top-level corporate and operating
structure map for {ROOT_ENTITY} (CSI), anchored at {ROOT_URL}, as of {today}.

First disambiguate this company from every other organization abbreviated
"CSI". The root entity for this task is the Toronto-based vertical-market
software acquirer whose official website is {ROOT_URL}.

Operational definition of an "allied entity" for this research:
1. CSI itself.
2. Current operating groups explicitly identified by CSI.
3. Current controlled, wholly owned, majority-owned, or publicly listed
   subsidiaries and spin-outs that CSI still controls.
4. Current acquisition platforms, divisions, or business units explicitly
   presented as part of CSI or an operating group.
5. Current associates, joint ventures, or equity investments disclosed by CSI,
   clearly classified as such rather than as subsidiaries.
6. Announced but not yet closed acquisitions, clearly marked pending.

Exclude:
- customers, vendors, resellers, generic technology partners, and charities;
- companies connected only through a director's outside role;
- mere product names unless the product is publicly operated as a distinct
  brand or business;
- former/divested entities from the current registry (they may be recorded only
  as former entities when needed to explain a relationship);
- unsupported entities found only in aggregators, social media, or name-matched
  search results.

Candidate operating-group seeds are listed below. They are hints, not facts.
Revalidate the current list from CSI's official operating-groups page and latest
public filings. Add new current groups and remove or reclassify former ones.

{seed_text}

Evidence rules:
- Prioritize CSI's official website, current annual/interim filings, management
  circulars, official operating-group sites, official entity sites, SEDAR+,
  securities-exchange sources, and government registries.
- A corporate relationship must have at least one first-party or regulatory
  source. Secondary news may corroborate but must not be the sole basis for
  classifying control or ownership.
- Use exact ownership percentages only when a dated source states them. Never
  derive ownership percentages from share counts unless the source itself does
  so.
- Distinguish legal entity, operating group, division, portfolio company, and
  brand. Use null when a legal name, percentage, date, or headquarters location
  cannot be verified.
- Use exact dates for time-sensitive claims and state the ownership "as of"
  date.
- Keep evidence summaries factual and brief. Prefer no more than three evidence
  records per entity.
- Do not claim that the result is a complete legal-subsidiary register. Record
  public-disclosure limitations in the coverage object.

Research only the top-level structure in this pass. Detailed operating-group
portfolio enumeration will happen in separate passes.

{scope_guidance(config.scope)}
""".strip()


def build_group_prompt(config: Config, group: dict[str, str]) -> str:
    today = datetime.now(timezone.utc).date().isoformat()
    name = group["name"]
    website = group.get("official_website") or "unknown"
    domain = group.get("official_domain") or domain_from_url(website) or "unknown"

    return f"""
Outcome: create the most complete publicly verifiable current entity registry
for the {name} operating group in the {ROOT_ENTITY} ecosystem, as of {today}.

Starting points:
- CSI root: {ROOT_URL}
- Operating group: {name}
- Candidate official website: {website}
- Candidate official domain: {domain}

Before enumerating entities, revalidate that {name} is currently part of CSI and
that the candidate website belongs to the correct operating group.

Publicly disclosed portfolio scope:
- current portfolio companies;
- current subsidiaries, divisions, business units, acquisition platforms, and
  distinct business brands explicitly presented as part of {name};
- majority-owned or controlled listed entities where applicable;
- announced acquisitions not yet closed, marked announced_pending;
- former entities only when an official source is needed to prevent a false
  current classification.

Discovery method:
- Exhaust the official "portfolio", "our companies", "businesses", "brands",
  "divisions", "industries", "acquisitions", news, and sitemap-style pages that
  are publicly reachable.
- Search CSI and {name} first-party pages for alternate spellings, renamed
  companies, merged brands, and acquisition announcements.
- Use an entity's own official site to enrich its business and technology
  description, but use CSI or {name} first-party evidence to prove portfolio
  membership.
- Inspect current regulatory filings when the entity is public or when ownership
  structure is material.

Precision rules:
- Return one record per distinct current entity. Do not create duplicate records
  for spelling variants, localized sites, products, modules, or office locations.
- Do not treat a customer, partner, integration, event sponsor, executive's prior
  employer, or similarly named company as part of CSI.
- Every current entity must have at least one first-party or regulatory evidence
  item proving the relationship. Put unresolved names in unverified_candidates,
  not portfolio_entities.
- Use exact ownership percentages only when a dated source explicitly provides
  them. Otherwise use null and describe the relationship without inventing a
  percentage.
- Use exact dates when available; otherwise use null.
- Keep arrays and summaries concise: normally no more than five verticals, five
  products/signals, and three evidence items per entity.

Coverage and stopping rules:
- Return no more than {config.max_entities_per_group} portfolio entity records.
- If the official public index exceeds that number, set coverage_status to
  limit_reached, report the limitation, and do not imply completeness.
- If the official portfolio is not publicly enumerated, set coverage_status to
  partial or no_public_index and explain what was and was not discoverable.
- "Complete" means complete against a dated public index, never a guarantee of
  CSI's internal legal-entity register.

{scope_guidance(config.scope)}
""".strip()


# ---------------------------------------------------------------------------
# OpenAI Responses API orchestration
# ---------------------------------------------------------------------------


def response_to_dict(response: Any) -> dict[str, Any]:
    if hasattr(response, "model_dump"):
        return response.model_dump(mode="json", exclude_none=True)
    if hasattr(response, "to_dict"):
        return response.to_dict()
    if hasattr(response, "model_dump_json"):
        return json.loads(response.model_dump_json())
    raise TypeError("The SDK response could not be converted to a dictionary.")


def build_web_tool(
    config: Config,
    *,
    allowed_domains: list[str] | None,
    blocked_domains: list[str] | None,
) -> dict[str, Any]:
    tool: dict[str, Any] = {
        "type": "web_search",
        "search_context_size": "high",
        "return_token_budget": config.web_token_budget,
        "external_web_access": True,
    }

    filters: dict[str, Any] = {}
    if allowed_domains:
        filters["allowed_domains"] = sorted(set(allowed_domains))[:100]
    if blocked_domains:
        filters["blocked_domains"] = sorted(set(blocked_domains))[:100]
    if filters:
        tool["filters"] = filters

    return tool


def schema_format(name: str, schema: dict[str, Any]) -> dict[str, Any]:
    return {
        "type": "json_schema",
        "name": name[:64],
        "strict": True,
        "schema": schema,
    }


def run_background_research(
    client: OpenAI,
    config: Config,
    *,
    job_name: str,
    prompt: str,
    schema_name: str,
    schema: dict[str, Any],
    allowed_domains: list[str] | None = None,
    blocked_domains: list[str] | None = None,
) -> Any:
    """Create, poll, and return one background Responses API research job."""

    safe_job = slugify(job_name)[:64] or "research"
    print(f"\nStarting research job: {job_name}")

    response = client.responses.create(
        model=config.model,
        reasoning={"effort": config.reasoning_effort},
        input=prompt,
        tools=[
            build_web_tool(
                config,
                allowed_domains=allowed_domains,
                blocked_domains=blocked_domains,
            )
        ],
        tool_choice="required",
        include=["web_search_call.action.sources"],
        max_tool_calls=config.max_tool_calls_per_job,
        max_output_tokens=config.max_output_tokens,
        text={
            "verbosity": "low",
            "format": schema_format(schema_name, schema),
        },
        metadata={
            "workflow": "csi-entity-research",
            "job": safe_job,
            "scope": config.scope,
        },
        background=True,
        store=True,
    )

    print(f"Response ID: {response.id}")
    deadline = time.monotonic() + config.max_wait_seconds
    previous_status: str | None = None

    try:
        while response.status in {"queued", "in_progress"}:
            if response.status != previous_status:
                print(f"Status: {response.status}")
                previous_status = response.status

            if time.monotonic() >= deadline:
                try:
                    client.responses.cancel(response.id)
                finally:
                    raise TimeoutError(
                        f"Job '{job_name}' exceeded {config.max_wait_seconds} seconds "
                        "and was cancelled."
                    )

            time.sleep(config.poll_seconds)
            response = client.responses.retrieve(response.id)
    except KeyboardInterrupt:
        try:
            client.responses.cancel(response.id)
            print(f"\nCancelled active job: {job_name}")
        except Exception:
            print(f"\nInterrupted; cancellation of '{job_name}' could not be confirmed.")
        raise

    print(f"Final status: {response.status}")

    if response.status != "completed":
        payload = response_to_dict(response)
        details = (
            payload.get("error")
            or payload.get("incomplete_details")
            or "No additional error details were returned."
        )
        raise RuntimeError(f"Job '{job_name}' did not complete: {details}")

    return response


def parse_structured_output(response: Any) -> dict[str, Any]:
    text = (getattr(response, "output_text", "") or "").strip()
    if not text:
        raise ValueError("The response contained no output_text.")

    try:
        value = json.loads(text)
    except json.JSONDecodeError:
        # Defensive fallback for an older SDK/model combination that wraps JSON
        # despite a structured-output request.
        match = re.search(r"```(?:json)?\s*(\{.*\})\s*```", text, flags=re.S)
        if not match:
            raise
        value = json.loads(match.group(1))

    if not isinstance(value, dict):
        raise TypeError("Structured output root must be a JSON object.")
    return value


# ---------------------------------------------------------------------------
# Source extraction and persistence
# ---------------------------------------------------------------------------


def add_source(
    source_map: dict[str, dict[str, Any]],
    source: dict[str, Any],
    source_kind: str,
    job_name: str,
    occurrence: dict[str, Any] | None = None,
) -> None:
    url = source.get("url")
    if not url:
        return

    record = source_map.setdefault(
        url,
        {
            "url": url,
            "title": source.get("title") or url,
            "source_kinds": [],
            "jobs": [],
            "occurrences": [],
        },
    )

    if source.get("title") and record["title"] == url:
        record["title"] = source["title"]

    if source_kind not in record["source_kinds"]:
        record["source_kinds"].append(source_kind)
    if job_name not in record["jobs"]:
        record["jobs"].append(job_name)

    for key, value in source.items():
        if key not in {"url", "title"} and value is not None:
            record.setdefault("metadata", {})[key] = value

    if occurrence:
        record["occurrences"].append(occurrence)


def extract_response_sources(
    response: Any,
    *,
    job_name: str,
    source_map: dict[str, dict[str, Any]],
    action_log: list[dict[str, Any]],
) -> None:
    payload = response_to_dict(response)

    for item in payload.get("output", []):
        item_type = item.get("type")

        if item_type == "web_search_call":
            action = item.get("action") or {}
            action_log.append(
                {
                    "job": job_name,
                    "call_id": item.get("id"),
                    "status": item.get("status"),
                    "action_type": action.get("type"),
                    "query": action.get("query"),
                    "queries": action.get("queries"),
                    "url": action.get("url"),
                    "pattern": action.get("pattern"),
                }
            )

            for source in action.get("sources") or []:
                if isinstance(source, dict):
                    add_source(
                        source_map,
                        source,
                        source_kind="consulted",
                        job_name=job_name,
                        occurrence={"web_search_call_id": item.get("id")},
                    )

        elif item_type == "message":
            for content in item.get("content", []):
                if content.get("type") != "output_text":
                    continue

                for annotation in content.get("annotations") or []:
                    citation = annotation.get("url_citation", annotation)
                    if not isinstance(citation, dict) or not citation.get("url"):
                        continue
                    add_source(
                        source_map,
                        citation,
                        source_kind="cited",
                        job_name=job_name,
                        occurrence={
                            "message_id": item.get("id"),
                            "start_index": citation.get("start_index"),
                            "end_index": citation.get("end_index"),
                        },
                    )


def save_job_artifacts(
    config: Config,
    *,
    job_name: str,
    response: Any,
    parsed: dict[str, Any],
) -> tuple[Path, Path]:
    config.raw_dir.mkdir(parents=True, exist_ok=True)
    config.parsed_dir.mkdir(parents=True, exist_ok=True)

    slug = slugify(job_name)
    raw_path = config.raw_dir / f"{slug}_response.json"
    parsed_path = config.parsed_dir / f"{slug}.json"

    raw_path.write_text(
        json.dumps(response_to_dict(response), indent=2, ensure_ascii=False),
        encoding="utf-8",
    )
    parsed_path.write_text(
        json.dumps(parsed, indent=2, ensure_ascii=False),
        encoding="utf-8",
    )
    return raw_path, parsed_path


# ---------------------------------------------------------------------------
# Entity normalization and de-duplication
# ---------------------------------------------------------------------------


def domain_from_url(url: str | None) -> str | None:
    if not url:
        return None
    candidate = url if "://" in url else f"https://{url}"
    try:
        host = (urlparse(candidate).hostname or "").lower().strip(".")
    except ValueError:
        return None
    if host.startswith("www."):
        host = host[4:]
    return host or None


def normalize_text(value: str | None) -> str:
    if not value:
        return ""
    value = unicodedata.normalize("NFKD", value)
    value = "".join(ch for ch in value if not unicodedata.combining(ch))
    value = value.casefold()
    value = re.sub(r"\b(incorporated|inc|limited|ltd|llc|plc|corp|corporation|company|co)\b", " ", value)
    value = re.sub(r"[^a-z0-9]+", " ", value)
    return " ".join(value.split())


def slugify(value: str) -> str:
    normalized = normalize_text(value)
    return re.sub(r"[^a-z0-9]+", "-", normalized).strip("-") or "item"


def entity_key(entity: dict[str, Any]) -> str:
    domain = entity.get("official_domain") or domain_from_url(entity.get("official_website"))
    legal = normalize_text(entity.get("legal_name"))
    name = normalize_text(entity.get("canonical_name"))
    parent = normalize_text(entity.get("direct_parent"))

    # Domain alone is insufficient because several brands may share a group
    # domain. Use it together with a normalized name.
    if domain and name:
        return f"domain-name:{domain.lower()}|{name}"
    if legal:
        return f"legal:{legal}"
    return f"name-parent:{name}|{parent}"


def confidence_rank(value: str | None) -> int:
    return {"low": 1, "medium": 2, "high": 3}.get(value or "", 0)


def stable_unique(values: Iterable[Any]) -> list[Any]:
    result: list[Any] = []
    seen: set[str] = set()
    for value in values:
        marker = json.dumps(value, sort_keys=True, ensure_ascii=False)
        if marker in seen:
            continue
        seen.add(marker)
        result.append(value)
    return result


def merge_entity(existing: dict[str, Any], incoming: dict[str, Any], job: str) -> dict[str, Any]:
    result = dict(existing)
    existing_conf = confidence_rank(existing.get("confidence"))
    incoming_conf = confidence_rank(incoming.get("confidence"))

    list_fields = {
        "aliases",
        "geographic_presence",
        "vertical_markets",
        "evidence",
        "ambiguities",
        "products_and_services",
        "technology_cloud_and_migration_signals",
        "strategic_signals",
        "research_jobs",
    }

    for key, value in incoming.items():
        if key in list_fields:
            prior = result.get(key) or []
            result[key] = stable_unique([*prior, *(value or [])])
            continue

        if value in (None, "", [], {}):
            continue

        current = result.get(key)
        if current in (None, "", [], {}):
            result[key] = value
        elif incoming_conf > existing_conf and key not in {"canonical_name", "legal_name"}:
            result[key] = value

    jobs = result.get("research_jobs") or []
    if job not in jobs:
        jobs.append(job)
    result["research_jobs"] = jobs

    result["official_domain"] = result.get("official_domain") or domain_from_url(
        result.get("official_website")
    )
    result["confidence"] = (
        incoming.get("confidence")
        if incoming_conf > existing_conf
        else existing.get("confidence")
    )
    return result


def build_registry(
    core: dict[str, Any],
    group_results: list[tuple[str, dict[str, Any]]],
) -> list[dict[str, Any]]:
    registry: dict[str, dict[str, Any]] = {}

    def ingest(entity: dict[str, Any], job: str) -> None:
        if not isinstance(entity, dict) or not entity.get("canonical_name"):
            return
        entity = dict(entity)
        entity["official_domain"] = entity.get("official_domain") or domain_from_url(
            entity.get("official_website")
        )
        entity["research_jobs"] = [job]
        key = entity_key(entity)
        if key in registry:
            registry[key] = merge_entity(registry[key], entity, job)
        else:
            registry[key] = entity

    ingest(core.get("root_entity") or {}, "core")
    for entity in core.get("operating_groups") or []:
        ingest(entity, "core")
    for entity in core.get("core_allied_entities") or []:
        ingest(entity, "core")

    for job_name, result in group_results:
        ingest(result.get("operating_group") or {}, job_name)
        for entity in result.get("portfolio_entities") or []:
            ingest(entity, job_name)

    records = list(registry.values())
    for record in records:
        digest = hashlib.sha1(entity_key(record).encode("utf-8")).hexdigest()[:12]
        record["entity_id"] = f"csi-{digest}"

    records.sort(
        key=lambda item: (
            normalize_text(item.get("operating_group")),
            normalize_text(item.get("canonical_name")),
        )
    )
    return records


def group_seed_from_entity(entity: dict[str, Any]) -> dict[str, str] | None:
    name = str(entity.get("canonical_name") or "").strip()
    website = str(entity.get("official_website") or "").strip()
    domain = str(entity.get("official_domain") or "").strip() or (domain_from_url(website) or "")
    if not name:
        return None
    return {
        "name": name,
        "official_website": website,
        "official_domain": domain,
    }


def choose_operating_groups(
    core: dict[str, Any],
    requested: tuple[str, ...],
) -> list[dict[str, str]]:
    discovered = [
        seed
        for entity in core.get("operating_groups") or []
        if (seed := group_seed_from_entity(entity)) is not None
        and entity.get("status") in {"current", "acquired_integrating", None}
    ]

    # A very short discovery result likely indicates a search/output problem;
    # fall back to official-page seeds rather than silently omitting groups.
    groups = discovered if len(discovered) >= 3 else list(SEED_OPERATING_GROUPS)

    deduped: dict[str, dict[str, str]] = {}
    for group in groups:
        key = normalize_text(group["name"])
        if key:
            deduped[key] = group

    selected = list(deduped.values())
    selected.sort(key=lambda item: normalize_text(item["name"]))

    if requested:
        wanted = [normalize_text(value) for value in requested]
        filtered = [
            group
            for group in selected
            if any(
                token == normalize_text(group["name"])
                or token in normalize_text(group["name"])
                or normalize_text(group["name"]) in token
                for token in wanted
            )
        ]
        if not filtered:
            available = ", ".join(group["name"] for group in selected)
            raise ValueError(
                "None of the requested groups matched the discovered groups. "
                f"Available groups: {available}"
            )
        selected = filtered

    return selected


# ---------------------------------------------------------------------------
# Export helpers
# ---------------------------------------------------------------------------


def flatten_for_csv(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (str, int, float)):
        return str(value)
    return json.dumps(value, ensure_ascii=False, sort_keys=True)


def write_registry_json(config: Config, registry: list[dict[str, Any]]) -> Path:
    path = config.run_dir / "csi_entity_registry.json"
    path.write_text(json.dumps(registry, indent=2, ensure_ascii=False), encoding="utf-8")
    return path


def write_app_dataset(config: Config, registry: list[dict[str, Any]]) -> Path:
    """Publish the normalized registry where the web proxy can load it."""
    path = config.app_dataset_path
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(registry, indent=2, ensure_ascii=False), encoding="utf-8")
    return path


def write_registry_csv(config: Config, registry: list[dict[str, Any]]) -> Path:
    path = config.run_dir / "csi_entity_registry.csv"
    base_fields = [
        "entity_id",
        "canonical_name",
        "legal_name",
        "aliases",
        "entity_type",
        "status",
        "relationship_to_csi",
        "direct_parent",
        "operating_group",
        "ownership_percent",
        "ownership_basis",
        "ownership_as_of",
        "official_website",
        "official_domain",
        "headquarters",
        "geographic_presence",
        "vertical_markets",
        "business_summary",
        "products_and_services",
        "technology_cloud_and_migration_signals",
        "strategic_signals",
        "acquisition_or_formation_date",
        "public_listing",
        "relationship_summary",
        "confidence",
        "ambiguities",
        "evidence",
        "research_jobs",
    ]

    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=base_fields, extrasaction="ignore")
        writer.writeheader()
        for record in registry:
            writer.writerow({field: flatten_for_csv(record.get(field)) for field in base_fields})
    return path


def write_relationships_csv(config: Config, registry: list[dict[str, Any]]) -> Path:
    path = config.run_dir / "csi_entity_relationships.csv"
    fields = [
        "source_parent",
        "target_entity",
        "relationship",
        "ownership_percent",
        "ownership_as_of",
        "operating_group",
        "status",
        "confidence",
        "evidence_urls",
    ]

    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fields)
        writer.writeheader()
        for entity in registry:
            parent = entity.get("direct_parent")
            relationship = entity.get("relationship_to_csi")
            if not parent and relationship == "ultimate_parent":
                continue
            evidence_urls = [
                item.get("url")
                for item in entity.get("evidence") or []
                if isinstance(item, dict) and item.get("url")
            ]
            writer.writerow(
                {
                    "source_parent": parent or ROOT_ENTITY,
                    "target_entity": entity.get("canonical_name") or "",
                    "relationship": relationship or "",
                    "ownership_percent": flatten_for_csv(entity.get("ownership_percent")),
                    "ownership_as_of": entity.get("ownership_as_of") or "",
                    "operating_group": entity.get("operating_group") or "",
                    "status": entity.get("status") or "",
                    "confidence": entity.get("confidence") or "",
                    "evidence_urls": " | ".join(stable_unique(evidence_urls)),
                }
            )
    return path


def markdown_escape(value: Any) -> str:
    text = "" if value is None else str(value)
    return text.replace("|", "\\|").replace("\n", " ").strip()


def write_summary_markdown(
    config: Config,
    *,
    core: dict[str, Any],
    group_results: list[tuple[str, dict[str, Any]]],
    registry: list[dict[str, Any]],
    failed_jobs: list[dict[str, str]],
) -> Path:
    path = config.run_dir / "csi_entity_research_summary.md"
    generated = datetime.now(timezone.utc).isoformat()

    counts_by_group: dict[str, int] = {}
    counts_by_type: dict[str, int] = {}
    low_confidence: list[dict[str, Any]] = []

    for entity in registry:
        group = entity.get("operating_group") or "CSI / unassigned"
        counts_by_group[group] = counts_by_group.get(group, 0) + 1
        entity_type = entity.get("entity_type") or "unknown"
        counts_by_type[entity_type] = counts_by_type.get(entity_type, 0) + 1
        if entity.get("confidence") == "low" or entity.get("ambiguities"):
            low_confidence.append(entity)

    lines = [
        "# CSI Entity and Allied-Entity Research Summary",
        "",
        f"- Generated: `{generated}`",
        f"- Root entity: **{ROOT_ENTITY}**",
        f"- Root website: {ROOT_URL}",
        f"- Scope: `{config.scope}`",
        f"- Model: `{config.model}`",
        f"- Consolidated entity records: **{len(registry)}**",
        "",
        "## Scope and interpretation",
        "",
        "The term *allied entity* is used as a research label, not as a legal",
        "conclusion. Each record carries a specific relationship classification,",
        "dated evidence where available, confidence, and ambiguity notes. This",
        "registry reflects public disclosure and is not guaranteed to reproduce",
        "CSI's internal legal-subsidiary register.",
        "",
        "## Top-level coverage",
        "",
        f"- Core coverage status: `{(core.get('coverage') or {}).get('coverage_status', 'unknown')}`",
        f"- Operating groups identified: **{len(core.get('operating_groups') or [])}**",
        f"- Other core allied entities identified: **{len(core.get('core_allied_entities') or [])}**",
        "",
        "## Records by operating group",
        "",
        "| Operating group | Records |",
        "|---|---:|",
    ]

    for group, count in sorted(counts_by_group.items(), key=lambda item: normalize_text(item[0])):
        lines.append(f"| {markdown_escape(group)} | {count} |")

    lines.extend(
        [
            "",
            "## Records by entity type",
            "",
            "| Entity type | Records |",
            "|---|---:|",
        ]
    )
    for entity_type, count in sorted(counts_by_type.items()):
        lines.append(f"| {markdown_escape(entity_type)} | {count} |")

    lines.extend(
        [
            "",
            "## Operating-group research coverage",
            "",
            "| Job | Coverage | Records returned | Reported portfolio count |",
            "|---|---|---:|---|",
        ]
    )
    for job_name, result in group_results:
        coverage = result.get("coverage") or {}
        lines.append(
            "| "
            + " | ".join(
                [
                    markdown_escape(job_name),
                    markdown_escape(coverage.get("coverage_status")),
                    markdown_escape(coverage.get("records_returned")),
                    markdown_escape(coverage.get("reported_portfolio_count")),
                ]
            )
            + " |"
        )

    if failed_jobs:
        lines.extend(["", "## Failed or incomplete jobs", ""])
        for item in failed_jobs:
            lines.append(f"- **{markdown_escape(item['job'])}:** {markdown_escape(item['error'])}")

    lines.extend(
        [
            "",
            "## Low-confidence or ambiguous records",
            "",
            "| Entity | Group | Confidence | Ambiguities |",
            "|---|---|---|---|",
        ]
    )
    for entity in low_confidence[:200]:
        lines.append(
            "| "
            + " | ".join(
                [
                    markdown_escape(entity.get("canonical_name")),
                    markdown_escape(entity.get("operating_group")),
                    markdown_escape(entity.get("confidence")),
                    markdown_escape("; ".join(entity.get("ambiguities") or [])),
                ]
            )
            + " |"
        )
    if len(low_confidence) > 200:
        lines.append(f"\n_Only the first 200 of {len(low_confidence)} flagged records are shown here._")

    lines.extend(
        [
            "",
            "## Output files",
            "",
            "- `csi_entity_registry.json`: complete normalized entity records.",
            "- `csi_entity_registry.csv`: tabular entity export.",
            "- `csi_entity_relationships.csv`: parent-to-entity relationship edges.",
            "- `csi_sources.json`: all consulted/cited URLs and search actions.",
            "- `parsed/`: structured result from each research job.",
            "- `raw/`: complete Responses API payload for each job.",
            "",
        ]
    )

    path.write_text("\n".join(lines), encoding="utf-8")
    return path


def write_source_registry(
    config: Config,
    *,
    source_map: dict[str, dict[str, Any]],
    action_log: list[dict[str, Any]],
) -> Path:
    path = config.run_dir / "csi_sources.json"
    sources = sorted(
        source_map.values(),
        key=lambda item: (str(item.get("title", "")).casefold(), item["url"]),
    )
    payload = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "sources": sources,
        "research_actions": action_log,
    }
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    return path


def write_manifest(
    config: Config,
    *,
    files: list[Path],
    failed_jobs: list[dict[str, str]],
) -> Path:
    path = config.run_dir / "manifest.json"
    payload = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(),
        "root_entity": ROOT_ENTITY,
        "root_url": ROOT_URL,
        "configuration": {
            "model": config.model,
            "reasoning_effort": config.reasoning_effort,
            "max_tool_calls_per_job": config.max_tool_calls_per_job,
            "web_token_budget": config.web_token_budget,
            "max_output_tokens": config.max_output_tokens,
            "scope": config.scope,
            "max_entities_per_group": config.max_entities_per_group,
            "requested_groups": list(config.requested_groups),
        },
        "files": [str(file.relative_to(config.run_dir)) for file in files],
        "failed_jobs": failed_jobs,
    }
    path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    return path


# ---------------------------------------------------------------------------
# Configuration and main workflow
# ---------------------------------------------------------------------------


def parse_args() -> Config:
    parser = argparse.ArgumentParser(
        description="Research CSI and its publicly disclosed allied entities."
    )
    parser.add_argument(
        "--scope",
        choices=["core", "portfolio", "full"],
        default=os.getenv("CSI_RESEARCH_SCOPE", "full"),
        help="core=top-level only; portfolio=entity map; full=entity map plus public technical/strategic signals",
    )
    parser.add_argument(
        "--group",
        action="append",
        default=[],
        help="Limit portfolio research to a named operating group. Repeatable.",
    )
    parser.add_argument(
        "--max-entities-per-group",
        type=int,
        default=int(os.getenv("CSI_MAX_ENTITIES_PER_GROUP", "300")),
    )
    parser.add_argument(
        "--output-dir",
        default=os.getenv("CSI_OUTPUT_DIR", "./csi_research_output"),
    )
    parser.add_argument(
        "--run-id",
        default=os.getenv("CSI_RUN_ID")
        or datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ"),
    )
    parser.add_argument(
        "--app-dataset-path",
        default=os.getenv("CSI_APP_DATASET_PATH", "./proxy-app/data/csi_entity_registry.json"),
        help="Write a copy of the final registry for the web app/proxy to load.",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Show the planned research jobs without calling the API.",
    )
    args = parser.parse_args()

    script_root = Path(__file__).resolve().parent
    app_dataset_path = Path(args.app_dataset_path).expanduser()
    if not app_dataset_path.is_absolute():
        app_dataset_path = script_root / app_dataset_path

    return Config(
        model=os.getenv("OPENAI_RESEARCH_MODEL", "gpt-5.5"),
        reasoning_effort=os.getenv("OPENAI_REASONING_EFFORT", "high"),
        max_tool_calls_per_job=int(os.getenv("OPENAI_MAX_TOOL_CALLS_PER_JOB", "35")),
        web_token_budget=os.getenv("OPENAI_WEB_TOKEN_BUDGET", "default"),
        max_output_tokens=int(os.getenv("OPENAI_MAX_OUTPUT_TOKENS", "70000")),
        poll_seconds=int(os.getenv("OPENAI_POLL_SECONDS", "10")),
        max_wait_seconds=int(os.getenv("OPENAI_MAX_WAIT_SECONDS", "7200")),
        scope=args.scope,
        max_entities_per_group=args.max_entities_per_group,
        output_root=Path(args.output_dir).expanduser().resolve(),
        run_id=slugify(args.run_id),
        app_dataset_path=app_dataset_path.resolve(),
        requested_groups=tuple(args.group),
        dry_run=args.dry_run,
    )


def load_openai_key_from_keyvault_if_needed(dry_run: bool) -> None:
    """Populate OPENAI_API_KEY from Azure Key Vault when configured.

    This avoids adding Azure SDK dependencies to the research script. The secret
    value is never printed; it is stored only in this process environment for
    the OpenAI SDK.
    """
    existing = os.getenv("OPENAI_API_KEY")
    if existing and existing != "your_new_key_here":
        return
    if dry_run:
        return

    vault_name = os.getenv("OPENAI_KEYVAULT_NAME")
    secret_name = os.getenv("OPENAI_KEYVAULT_SECRET_NAME", "OPENAI-API-KEY")
    if not vault_name:
        return

    try:
        result = subprocess.run(
            [
                "az",
                "keyvault",
                "secret",
                "show",
                "--vault-name",
                vault_name,
                "--name",
                secret_name,
                "--query",
                "value",
                "-o",
                "tsv",
            ],
            check=True,
            capture_output=True,
            text=True,
        )
    except (OSError, subprocess.CalledProcessError) as exc:
        raise RuntimeError(
            f"Could not retrieve secret '{secret_name}' from Key Vault "
            f"'{vault_name}'. Confirm Azure CLI is installed, logged in, and "
            "has secret get permission."
        ) from exc

    value = result.stdout.strip()
    if not value:
        raise RuntimeError(
            f"Key Vault secret '{secret_name}' in vault '{vault_name}' is empty."
        )
    os.environ["OPENAI_API_KEY"] = value


def validate_config(config: Config) -> None:
    load_openai_key_from_keyvault_if_needed(config.dry_run)
    if not config.dry_run and not os.getenv("OPENAI_API_KEY"):
        raise RuntimeError(
            "OPENAI_API_KEY is not set. Export it as an environment variable "
            "or set OPENAI_KEYVAULT_NAME / OPENAI_KEYVAULT_SECRET_NAME so the "
            "script can retrieve it from Azure Key Vault."
        )
    if config.web_token_budget not in {"default", "unlimited"}:
        raise ValueError("OPENAI_WEB_TOKEN_BUDGET must be 'default' or 'unlimited'.")
    if config.reasoning_effort not in {"low", "medium", "high", "xhigh"}:
        raise ValueError(
            "OPENAI_REASONING_EFFORT must be low, medium, high, or xhigh."
        )
    if config.max_tool_calls_per_job <= 0:
        raise ValueError("OPENAI_MAX_TOOL_CALLS_PER_JOB must be greater than zero.")
    if config.max_output_tokens <= 0:
        raise ValueError("OPENAI_MAX_OUTPUT_TOKENS must be greater than zero.")
    if config.poll_seconds < 2:
        raise ValueError("OPENAI_POLL_SECONDS must be at least 2.")
    if config.max_wait_seconds <= 0:
        raise ValueError("OPENAI_MAX_WAIT_SECONDS must be greater than zero.")
    if config.max_entities_per_group <= 0:
        raise ValueError("CSI_MAX_ENTITIES_PER_GROUP must be greater than zero.")


def print_plan(config: Config) -> None:
    print("CSI research plan")
    print(f"  Root: {ROOT_ENTITY} — {ROOT_URL}")
    print(f"  Scope: {config.scope}")
    print(f"  Model: {config.model}")
    print(f"  Output: {config.run_dir}")
    print(f"  App dataset: {config.app_dataset_path}")
    print("  Jobs:")
    print("    1. Core corporate and operating-group discovery")
    if config.scope != "core":
        candidates = config.requested_groups or tuple(
            group["name"] for group in SEED_OPERATING_GROUPS
        )
        for index, group in enumerate(candidates, start=2):
            print(f"    {index}. Portfolio discovery: {group}")
    print(
        "\nThe actual operating-group job list is revalidated by the core pass "
        "before portfolio research begins."
    )


def main() -> int:
    config = parse_args()
    validate_config(config)

    if config.dry_run:
        print_plan(config)
        return 0

    config.run_dir.mkdir(parents=True, exist_ok=True)
    client = OpenAI(timeout=120.0, max_retries=5)
    include_intelligence = config.scope == "full"

    source_map: dict[str, dict[str, Any]] = {}
    action_log: list[dict[str, Any]] = []
    failed_jobs: list[dict[str, str]] = []
    group_results: list[tuple[str, dict[str, Any]]] = []
    generated_files: list[Path] = []
    active_response: Any | None = None

    try:
        core_response = run_background_research(
            client,
            config,
            job_name="core",
            prompt=build_core_prompt(config),
            schema_name="csi_core_entity_map",
            schema=core_result_schema(include_intelligence),
            allowed_domains=CORE_ALLOWED_DOMAINS,
            blocked_domains=BLOCKED_RESEARCH_DOMAINS,
        )
        active_response = core_response
        core = parse_structured_output(core_response)
        raw_path, parsed_path = save_job_artifacts(
            config,
            job_name="core",
            response=core_response,
            parsed=core,
        )
        generated_files.extend([raw_path, parsed_path])
        extract_response_sources(
            core_response,
            job_name="core",
            source_map=source_map,
            action_log=action_log,
        )

        groups: list[dict[str, str]] = []
        if config.scope != "core":
            groups = choose_operating_groups(core, config.requested_groups)
            print("\nOperating groups selected for portfolio research:")
            for group in groups:
                print(f"  - {group['name']} ({group.get('official_domain') or 'domain unknown'})")

        for group in groups:
            job_name = f"group-{group['name']}"
            try:
                response = run_background_research(
                    client,
                    config,
                    job_name=job_name,
                    prompt=build_group_prompt(config, group),
                    schema_name=f"csi_{slugify(group['name'])}_portfolio",
                    schema=group_result_schema(include_intelligence),
                    # Do not use an allow-list here: the model must be able to
                    # visit newly discovered first-party portfolio-company sites.
                    allowed_domains=None,
                    blocked_domains=BLOCKED_RESEARCH_DOMAINS,
                )
                active_response = response
                parsed = parse_structured_output(response)
                raw_path, parsed_path = save_job_artifacts(
                    config,
                    job_name=job_name,
                    response=response,
                    parsed=parsed,
                )
                generated_files.extend([raw_path, parsed_path])
                extract_response_sources(
                    response,
                    job_name=job_name,
                    source_map=source_map,
                    action_log=action_log,
                )
                group_results.append((job_name, parsed))
            except Exception as exc:
                error = f"{type(exc).__name__}: {exc}"
                print(f"WARNING: {job_name} failed: {error}", file=sys.stderr)
                failed_jobs.append({"job": job_name, "error": error})
                # Continue so completed groups are still exported.

        registry = build_registry(core, group_results)
        registry_json = write_registry_json(config, registry)
        app_dataset_json = write_app_dataset(config, registry)
        registry_csv = write_registry_csv(config, registry)
        relationships_csv = write_relationships_csv(config, registry)
        summary_md = write_summary_markdown(
            config,
            core=core,
            group_results=group_results,
            registry=registry,
            failed_jobs=failed_jobs,
        )
        sources_json = write_source_registry(
            config,
            source_map=source_map,
            action_log=action_log,
        )
        generated_files.extend(
            [registry_json, app_dataset_json, registry_csv, relationships_csv, summary_md, sources_json]
        )
        manifest = write_manifest(
            config,
            files=generated_files,
            failed_jobs=failed_jobs,
        )
        generated_files.append(manifest)

        print("\nResearch collection completed.")
        print(f"Run directory:     {config.run_dir}")
        print(f"Entity records:    {len(registry)}")
        print(f"Completed groups:  {len(group_results)}")
        print(f"Failed groups:     {len(failed_jobs)}")
        print(f"Summary:           {summary_md}")
        print(f"Entity JSON:       {registry_json}")
        print(f"App dataset JSON:  {app_dataset_json}")
        print(f"Entity CSV:        {registry_csv}")
        print(f"Relationships CSV: {relationships_csv}")
        print(f"Sources:           {sources_json}")
        print(f"Manifest:          {manifest}")
        return 0 if not failed_jobs else 2

    except KeyboardInterrupt:
        if active_response is not None and getattr(active_response, "status", None) in {
            "queued",
            "in_progress",
        }:
            try:
                client.responses.cancel(active_response.id)
                print("\nActive background response cancelled.")
            except Exception:
                print("\nInterrupted; cancellation could not be confirmed.")
        return 130

    except Exception as exc:
        print(f"\nERROR: {type(exc).__name__}: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
