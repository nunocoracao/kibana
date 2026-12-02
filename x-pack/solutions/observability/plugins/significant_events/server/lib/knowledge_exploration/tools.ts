/*
 * Copyright Elasticsearch B.V. and/or licensed to Elasticsearch B.V. under one
 * or more contributor license agreements. Licensed under the Elastic License
 * 2.0; you may not use this file except in compliance with the Elastic License
 * 2.0.
 */

import type { estypes } from '@elastic/elasticsearch';
import { getEsqlColumnSchema, getSigEventsLogPatternsEsql } from '@kbn/ai-tools';
import type { KibanaRequest } from '@kbn/core/server';
import type { ToolDefinition } from '@kbn/inference-common';
import type { NightshiftSource } from '@kbn/nightshift-shared';
import type { BaseFeature, StreamQuery } from '@kbn/significant-events-schema';
import {
  hasSameFingerprint,
  identifiedFeatureSchema,
  mergeFeature,
  normalizeFeatureSlug,
} from '@kbn/significant-events-schema';
import { stableStringify } from '@kbn/std';
import { deriveQueryType } from '@kbn/streams-schema';
import { createTracedEsClient } from '@kbn/traced-es-client';
import { lazySchema, z } from '@kbn/zod/v4';
import { createHash } from 'node:crypto';
import type { ExplorationCheckpoint, ExplorationRun } from '../../../common/knowledge_exploration';
import type { RouteHandlerScopedClients } from '../../routes/types';
import type { SignificantEventsServer } from '../../types';
import { validateEsqlQueryForSourceOrThrow } from '../significant_events/validate_esql_query';
import type { ObservedEntity } from './dependency_evidence';
import {
  dependencyCandidates,
  directedPeers,
  rowIdentity,
  type DirectedPeer,
} from './dependency_evidence';
import { esqlGuideTool, readEsqlGuide } from './esql_guide';
import { pageSourceFields } from './source_paging';
import {
  buildServiceScopeFilter,
  entityName,
  sourceIdentityColumns,
  mappedKubernetesFields,
  mappedWorkloadFields,
  sourceLogExpression,
} from './source_scope';
import {
  explorationWindowSchema,
  sourceTimeWindow,
  summarizeVolume,
  volumeQuery,
} from './source_volume';
type EvidenceCell = { name: string; type: string; value: estypes.FieldValue };
type ToolResponseStructured = Record<string, unknown>;
type ToolDefinitions = Record<string, ToolDefinition>;

const stringSchema = lazySchema(() => z.string().max(255));
const sourceIdsSchema = lazySchema(() => z.array(stringSchema).min(1).max(100));
const sourceQuerySchema = lazySchema(() =>
  z.object({
    sourceIds: sourceIdsSchema,
    template: z.enum([
      'volume',
      'profile',
      'novelty',
      'schema',
      'inventory',
      'patterns',
      'relationships',
      'infrastructure',
      'technology',
      'peers',
      'trace_links',
      'custom',
      'samples',
    ]),
    pipeline: z.string().max(10000).optional(),
    sampleProbability: z.number().min(0.0001).max(1).optional(),
    compareEndOffsetMinutes: z.number().int().min(1).max(5256000).optional(),
    serviceNames: z.array(stringSchema).max(25).optional(),
    serviceNamespace: stringSchema.optional().transform((value) => value || undefined),
    checkpointKey: z.string().max(100).optional(),
    maxRows: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(25)
      .transform((value) => Math.min(value, 100)),
    offset: z.number().int().min(0).max(10000).default(0),
    fieldSearch: z.string().max(1000).optional(),
    sampleKind: z
      .enum(['representative', 'dependencies', 'errors', 'startup', 'outcomes'])
      .default('representative'),
    lookbackHours: z.number().int().min(1).max(87600).optional(),
    ...explorationWindowSchema.shape,
  })
);
export const PROBLEM_AGENT_KNOWLEDGE_MARKER = 'nightshift:agent:problem-agent';

const queryKiInputSchema = lazySchema(() =>
  z.object({
    id: z.string().min(1).max(255),
    title: z.string().min(1).max(255),
    description: z.string().max(2000),
    esql: z.object({ query: z.string().min(1).max(10000) }),
    severity_score: z.number().min(0).max(100).optional(),
    evidence: z.array(z.string().max(2000)).max(5).optional(),
    features: z
      .array(z.union([z.string().min(1).max(255), z.object({ id: z.string().min(1).max(255) })]))
      .max(25)
      .transform((features) =>
        features.map((feature) => (typeof feature === 'string' ? { id: feature } : feature))
      )
      .optional(),
  })
);
const knowledgeSchema = lazySchema(() =>
  z.object({
    action: z.enum(['index', 'read', 'upsert']),
    sourceId: stringSchema.optional(),
    ids: z.array(stringSchema).max(25).optional(),
    query: z.string().max(500).optional(),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(100).default(50),
    includeProvenance: z.boolean().default(false),
    countOnly: z.boolean().default(false),
    kind: z.enum(['feature', 'query']).optional(),
    featureType: stringSchema.optional(),
    cursor: z.string().max(8192).optional(),
    queryOffset: z.number().int().min(0).optional(),
    featuresJson: z.string().max(64000).optional(),
    queriesJson: z.string().max(64000).optional(),
    queries: z.array(queryKiInputSchema).max(25).optional(),
    features: z
      .array(
        identifiedFeatureSchema.and(
          z.object({ evidence_refs: z.array(z.string().max(30)).max(25).optional() })
        )
      )
      .max(25)
      .optional(),
  })
);
const kibanaSchema = lazySchema(() =>
  z.object({
    action: z.enum(['catalog', 'describe', 'execute']),
    offset: z.number().int().min(0).default(0),
    limit: z.number().int().min(1).max(60).default(30),
    toolId: stringSchema.optional(),
    parameters: z.record(z.string().max(100), z.json()).optional(),
    parametersJson: z.string().max(10000).optional(),
    query: z.string().max(200).optional(),
    checkpointKey: z.string().max(100).optional(),
  })
);
const KNOWLEDGE_DIMENSIONS = [
  'entities',
  'dependencies',
  'infrastructure',
  'technologies',
  'schema',
] as const;
const DIMENSION_STATUSES = ['learned', 'already_known', 'unobservable', 'unexplored'] as const;
const MAX_REMAINING_GAPS = 20;
const finishSchema = lazySchema(() =>
  z.object({
    outcome: z.enum(['learned', 'nothing_new', 'partial']),
    summary: z.string().min(1).max(2000),
    coverageComplete: z.boolean(),
    remainingGaps: z.array(z.string().min(1).max(500)).max(MAX_REMAINING_GAPS),
    dimensionReview: z
      .array(
        z.object({
          namespace: z.string().min(1).max(255),
          dimension: z.enum(KNOWLEDGE_DIMENSIONS),
          status: z.enum(DIMENSION_STATUSES),
          basis: z.string().min(1).max(300),
        })
      )
      .min(1)
      .max(100),
  })
);

/** Unexplored dimensions become carried-over gaps so the next run resumes them. */
export const mergeUnexploredDimensions = (
  remainingGaps: string[],
  review: Array<{ namespace: string; dimension: string; status: string; basis: string }>
): string[] => {
  const unexplored = review
    .filter((item) => item.status === 'unexplored')
    .map((item) => `${item.namespace}: ${item.dimension} unexplored (${item.basis})`.slice(0, 500));
  return [...new Set([...remainingGaps, ...unexplored])].slice(0, MAX_REMAINING_GAPS);
};

const boundedNumber = (minimum: number, maximum: number) => ({
  type: 'number' as const,
  minimum,
  maximum,
  multipleOf: 1,
});
const boundedString = (maxLength: number) => ({ type: 'string' as const, maxLength });
const probabilityBounds = { type: 'number' as const, minimum: 0.0001, maximum: 1 };
const sourcePaging = {
  defaultOffset: 0,
  maxOffset: 10000,
  defaultLimit: 50,
  maxLimit: 100,
} as const;
const detectionSourcesSchema = lazySchema(() =>
  z.object({
    offset: z.number().int().min(0).max(sourcePaging.maxOffset).default(sourcePaging.defaultOffset),
    limit: z.number().int().min(1).max(sourcePaging.maxLimit).default(sourcePaging.defaultLimit),
  })
);

export const explorationTools: ToolDefinitions = {
  esql_guide: esqlGuideTool,
  detection_sources: {
    description:
      'List metadata for enabled detection sources in this space. Call first and follow nextOffset while hasMore. Uses a fixed run-start catalog snapshot (snapshotAt); repeated calls do not refresh source configuration. Returns identity, type, configured viewName, description/tags and query revision. lastNoveltyCheckAt is only the last persisted novelty checkpoint, not a health assessment or latest telemetry. No telemetry is queried and listing a source does not establish access, traffic or health. Use knowledge_indicators for stored KIs and source_esql for schema, bounded volume/freshness probes and evidence.',
    schema: {
      type: 'object',
      properties: {
        offset: {
          ...boundedNumber(0, sourcePaging.maxOffset),
          description: `Zero-based offset into the enabled-source snapshot (default ${sourcePaging.defaultOffset}); use nextOffset to continue.`,
        },
        limit: {
          ...boundedNumber(1, sourcePaging.maxLimit),
          description: `Maximum number of source metadata records to return (default ${sourcePaging.defaultLimit}).`,
        },
      },
    },
  },
  source_esql: {
    description:
      'Read enabled logs, metrics and traces using bounded source-scoped ES|QL. Batch sourceIds. IMPORTANT: samples, patterns and relationships inspect LOG MESSAGES only. For metrics/traces use schema then template=custom with KEEP of observed fields and LIMIT, or compact STATS. A log-template unavailable result does not mean missing metric/span data. For traces, inspect actual kind, peer and duration rows; for metrics, inspect actual instrument values, types and units. novelty compares compact schema, service/deployment/version and categorized-pattern inventories against the previous successful run; unchanged counts do not cause novelty. Other templates: profile, schema, inventory, patterns, relationships, infrastructure, samples, custom. Use esql_guide topic=change_points for bounded CATEGORIZE + CHANGE_POINT recipes. profile optionally filters by fieldSearch (pipe-separated keywords), applies service/namespace scope and counts actual non-null observations for up to 12 mapped fields per page. Use it before interpreting sparse metric rows; schema presence is not populated data. samples provides bounded categorized excerpts per selected service, with sampleKind=outcomes to compare exact structured event labels by emitting service, including counts in the newest minute of that interval (include caller AND callee, then compare a preceding window); representative/dependencies/errors/startup are also available; no custom ES|QL needed. Every call REQUIRES explicit lookbackMinutes; there is no default. First use template=volume with an agent-chosen short interval to measure capped document count, docs/sec and latency without schema or pattern scans. Choose subsequent windows based on that result. Use endOffsetMinutes to sample earlier hours/minutes across a day; zero means now. Volume is source-wide, not service-filtered. A capped count is a lower bound, not an exact rate. On remote clusters avoid broad aggregates until probes justify them. Use esql_guide for query strategies and common syntax errors. Widen time for sparse services, startup evidence or unresolved connections; a quiet recent window is not proof of absence. LIMIT bounds output, not scanned data: always bound time and target fields/services before aggregating. Try targeted samples when aggregates omit a needed operation. infrastructure inventories actual non-null Kubernetes clusters/namespaces/nodes/workloads/pods, hosts/hostnames/IPs, containers and cloud resource fields together with service identity. Use fieldSearch for focused resource subsets (e.g. k8s.pod|k8s.node or host.name|host.ip), offset/maxRows to page. Do not group every mapped infrastructure field across a dense estate at once. Empty results mean absent metadata, never invent infrastructure. technology groups every emitting service and namespace by its populated SDK, runtime, language and framework fields (telemetry.sdk.*, telemetry.distro.*, process.runtime.*, service.language.*, service.framework.*, scope.name/version) in one compact STATS; use it once per source and window to ground technology KIs per service. peers groups every emitting service by the populated peer, destination and provider fields its own logs carry (peer.service, server.address, db.system, messaging.*, rpc.*, feature_flag.provider.name, url.domain); a caller naming a component there is direct dependency evidence. trace_links lists sets of two to four services that log under the same trace IDs, with trace counts: undirected candidates to confirm with samples before saving. relationships returns categorized representative dependency log clues grouped by service, with exact evidence references. Use it after the service inventory. candidates offers optional relationship hints from a few recognized formats; it is incomplete and never validates or gates KI writes. Inspect rows and structured payloads yourself even when candidates is empty. Use JSON_EXTRACT for JSON messages, FIELD_EXTRACT for mapped flattened objects, and DISSECT/GROK for plaintext. Schema columns are authoritative: never guess top-level fields; JSON keys inside message are not columns. Novelty/schema results have paging metadata; use offset/maxRows and schema fieldSearch (pipe-separated keywords) to request missing details. Views do not expose _id; use rowRefs, never fabricated document IDs. Include service.name and message for dependencies. For ratios, use floating-point arithmetic (1.0 * failures / total or TO_DOUBLE(failures) / total); integer division can silently turn a real partial failure rate into zero. Retain numerator and denominator while checking the result. CATEGORIZE must be first in STATS BY. COUNT_IF is unsupported; use SUM(CASE(condition, 1, 0)) or COUNT(*) WHERE condition. Alias aggregates explicitly: STATS count=COUNT(*) BY service.name | SORT count DESC; COUNT is not the column name of an unaliased COUNT(). infrastructure, samples, relationships and custom automatically apply serviceNames and serviceNamespace BEFORE the pipeline; these filters do not scope the source-wide schema/pattern catalog. Use samples for per-service log categories. For custom, relationships and samples, use offset zero and maxRows. If truncated, narrow the scope to inspect omitted cohorts. Empty optional filters mean no filter. Custom pipeline is appended to FROM the selected source view; no FROM/JOIN/ENRICH/FORK allowed. Use KEEP, STATS, CATEGORIZE and small LIMIT. For category shifts, STATS count=COUNT(*) BY pattern=CATEGORIZE(observed_message_field), bucket=BUCKET(@timestamp, 1 hour) | SORT pattern,bucket | CHANGE_POINT count ON bucket BY pattern | WHERE type IS NOT NULL; use at least 22 values per pattern, and treat pvalue as statistical evidence rather than severity. Logs templates do not replace metric/trace exploration: inspect actual populated instruments/span attributes using schema plus bounded custom queries. Preserve service and namespace. Returns compact changed rows first, truncation and query provenance.',
    schema: {
      type: 'object',
      properties: {
        sourceIds: { type: 'array', items: { type: 'string' } },
        template: {
          type: 'string',
          enum: [
            'volume',
            'profile',
            'novelty',
            'schema',
            'inventory',
            'patterns',
            'relationships',
            'infrastructure',
            'technology',
            'peers',
            'trace_links',
            'custom',
            'samples',
          ],
        },
        pipeline: { type: 'string' },
        serviceNames: { type: 'array', items: boundedString(255) },
        serviceNamespace: boundedString(255),
        checkpointKey: { type: 'string' },
        maxRows: boundedNumber(1, 100),
        offset: boundedNumber(0, 10000),
        fieldSearch: {
          ...boundedString(1000),
          description:
            'Pipe-separated mapped field keywords for schema/profile. Without a filter, profile pages up to 12 fields.',
        },
        sampleKind: {
          type: 'string',
          enum: ['representative', 'dependencies', 'errors', 'startup', 'outcomes'],
        },
        compareEndOffsetMinutes: {
          ...boundedNumber(1, 5256000),
          description:
            'For a single scoped samples/custom query, repeat the identical measurement over a separate historical window of the same length. Set this to the event index preOpeningEndOffsetMinutes plus a margin for detection delay. Returns baselineComparison with separate historical evidence references.',
        },
        endOffsetMinutes: {
          ...boundedNumber(0, 5256000),
          description:
            'End the interval this many minutes ago to sample older periods. Omit or use zero for now.',
        },
        sampleProbability: {
          ...probabilityBounds,
          description:
            'Optional ES|QL SAMPLE probability for exploratory custom/samples/relationships reads. Apply after source/time/service scope. Sample counts are approximate and cannot confirm incident rates or recovery; validate candidates with unsampled scoped reads.',
        },
        lookbackMinutes: {
          ...boundedNumber(1, 5256000),
          description:
            'Required, no default. Choose from a volume probe and the question being investigated; do not blindly scan 24 hours.',
        },
      },
      required: ['sourceIds', 'template', 'lookbackMinutes'],
    },
  },
  kibana_information: {
    description:
      'Inspect Kibana through available read-only tools: rules, alerts, SLOs, APM services, infrastructure, dashboards and related metadata. action=catalog lists compact tool IDs and descriptions, optionally filtered by query and paged with offset/limit (default 30, maximum 60); follow nextOffset; action=describe returns the selected tool input schema; action=execute invokes a catalogued read-only tool with parameters. Results are bounded. checkpointKey compares an inventory with its previous successful-run snapshot. Pass exactly one argument object when supplying arguments: parameters or parametersJson. For parametersJson use, a JSON-encoded object matching the described schema, for example {"serviceName":"gateway","start":"now-24h","end":"now"}. This supports dynamic Kibana tool inputs on models with fixed object schemas. Validation failures return the actual input schema; correct the missing fields rather than repeating an empty object.',
    schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['catalog', 'describe', 'execute'] },
        toolId: { type: 'string' },
        parameters: { type: 'object', properties: {} },
        parametersJson: boundedString(10000),
        offset: { type: 'number', description: 'Catalog offset, default 0.' },
        limit: { ...boundedNumber(1, 60), description: 'Catalog page size, default 30.' },
        query: boundedString(200),
        checkpointKey: { type: 'string' },
      },
      required: ['action'],
    },
  },
  knowledge_indicators: {
    description:
      'Read/write existing-schema feature KIs and non-rule-backed stats query KIs. Use index with countOnly=true for storage-side feature/query totals and counts per source, kind and category. groupsTruncated indicates additional groups; use sourceId to narrow. For compact listings use limit (default 50, maximum 100), kind=feature/query, featureType, sourceId and optional keywords matching indexed ID/title/description/type or saved ES|QL. Follow nextCursor with the same filters. One cursor covers records and queryRecords. Use read for properties, evidence and full ES|QL. read fetches selected feature/query IDs (max 25) across enabled sources or one sourceId, details later. read defaults to compact semantic details and bounded exact evidence; keep includeProvenance=false for ordinary monitoring/investigation; includeProvenance=true requests the stored extraction history. Follow hasMore/nextOffset for detail pages. upsert batches schema-valid features for one enabled source (featuresJson accepts up to 100 and is split into batches of 25 server-side; valid records persist while malformed records return compact ID/field rejections. An esql.query measurement accidentally included in featuresJson is routed to native query storage, never treated as a feature. features accepts 25). Prefer queries: a structured array of up to 25 query KIs with id/title/description/esql.query and optional evidence/features (logical KI ID strings). esql.query may be a validated source-scoped pipeline; the server adds the exact configured FROM view. Complete queries must use detection_sources.viewName. Do not double-escape ES|QL quotes. queriesJson remains a JSON-string alternative accepting feature ID strings or {id} objects; only stats queries are accepted, so extraction never creates alert rules. Reuse IDs; prefer evidence_refs from source_esql rowRefs/entityGaps/patterns with evidence=[] so the server copies exact evidence; only observed document IDs. The tool checks schema and ID/type collisions, not the quality or interpretation of evidence. Writes are merged and provenance is recorded. Each observing source needs its own service entity anchor for downstream native-rule associations: an entity saved on logs is not a source-local entity on metrics/traces. Reuse logical IDs across sources, deduplicate within each source. needsDetails means evidence was not delivered: narrow to one namespace with maxRows=5 before judging completeness. Write dependencies with properties.source/target as actual service names and properties.source_namespace/target_namespace, not top-level fields or KI IDs. Use evidence_refs for exact observed log rows. Infrastructure KIs use type=infrastructure and subtype=kubernetes_cluster/kubernetes_namespace/kubernetes_node/kubernetes_workload/kubernetes_pod/host/container/cloud_resource/network_endpoint. Properties are extensible; use name plus actual cluster/node/pod/workload/host_name/host_id/hostname/ip/ips/container_id/image/provider/region/zone/service_name/service_namespace as observed. Reuse identities and link only services observed on that resource. Also persist observed technology, infrastructure and schema KIs, including log formats (schema/log_format with properties.format and properties.services naming every emitting service that uses it) and recurring operational patterns as schema/log_pattern. Never infer languages from log formatting alone. Omit sourceId for an index/read across all enabled sources. Upsert requires one exact sourceId; send one write call at a time per source and retry a source-write-in-progress error only after its current write finishes. Prefer featuresJson for upsert: a compact JSON-encoded array using only needed property keys, avoiding fixed-schema placeholder fields. The same KI schema and 25-item limit apply; features remains supported. Valid evidence_refs are authoritative: the server copies real evidence, so omit redundant literal evidence. Upsert responses echo sourceId and non-blocking warnings for evidence references from another source or unknown handles; inspect them and correct ownership rather than ignoring a successful-but-misattributed batch. Never combine metric and trace contracts under one sourceId. Save useful discoveries immediately in small coherent batches as evidence is established; do not hold all KIs until the end of exploration. Each dependency has one actual caller and one actual target, never a pipe-joined endpoint family. This tool does not generate alert rules.',
    schema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['index', 'read', 'upsert'] },
        sourceId: {
          type: 'string',
          description:
            'For upsert, use the exact observing source ID from detection_sources. Send queries and features for one source per call.',
        },
        ids: { type: 'array', items: { type: 'string' } },
        query: { type: 'string' },
        offset: boundedNumber(0, 10000),
        limit: boundedNumber(1, 100),
        countOnly: { type: 'boolean' },
        kind: { type: 'string', enum: ['feature', 'query'] },
        featureType: boundedString(255),
        cursor: boundedString(8192),
        includeProvenance: { type: 'boolean' },
        featuresJson: boundedString(64000),
        queriesJson: boundedString(64000),
        queries: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: boundedString(255),
              title: boundedString(255),
              description: boundedString(2000),
              esql: {
                type: 'object',
                properties: { query: boundedString(10000) },
                required: ['query'],
              },
              features: { type: 'array', items: boundedString(255) },
              evidence: { type: 'array', items: boundedString(2000) },
              severity_score: { type: 'number' },
            },
            required: ['id', 'title', 'description', 'esql'],
          },
        },

        features: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              type: {
                type: 'string',
                enum: ['entity', 'dependency', 'infrastructure', 'technology', 'schema'],
              },
              subtype: { type: 'string' },
              title: { type: 'string' },
              description: { type: 'string' },
              properties: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  service_namespace: { type: 'string' },
                  source: {
                    type: 'string',
                    description: 'Exact observed caller SERVICE NAME, never a KI ID',
                  },
                  target: {
                    type: 'string',
                    description: 'Exact observed downstream SERVICE NAME, never a KI ID',
                  },
                  source_namespace: { type: 'string' },
                  target_namespace: { type: 'string' },
                  protocol: { type: 'string' },
                  version: { type: 'string' },
                  service_name: { type: 'string' },
                  cluster: { type: 'string' },
                  namespace: { type: 'string' },
                  node: { type: 'string' },
                  workload: { type: 'string' },
                  pod: { type: 'string' },
                  pod_uid: { type: 'string' },
                  host_name: { type: 'string' },
                  host_id: { type: 'string' },
                  hostname: { type: 'string' },
                  ip: { type: 'string' },
                  ips: { type: 'array', items: { type: 'string' } },
                  container_id: { type: 'string' },
                  image: { type: 'string' },
                  provider: { type: 'string' },
                  region: { type: 'string' },
                  zone: { type: 'string' },
                },
              },
              confidence: { type: 'number' },
              evidence: { type: 'array', items: { type: 'string' } },
              evidence_refs: { type: 'array', items: { type: 'string' } },
              evidence_doc_ids: { type: 'array', items: { type: 'string' } },
              tags: { type: 'array', items: { type: 'string' } },
              meta: { type: 'object', properties: {} },
            },
            required: [
              'id',
              'type',
              'subtype',
              'title',
              'description',
              'properties',
              'confidence',
              'evidence',
              'tags',
            ],
          },
        },
      },
      required: ['action'],
    },
  },
  finish_exploration: {
    description:
      'End this run after complete novelty checks and relevant exploration. nothing_new requires healthy untruncated coverage; learned reports validated knowledge added/updated; partial preserves gaps for the next run. Report coverageComplete and remainingGaps for the evidence needed by this run. Representative aggregates and targeted samples are sufficient; do not exhaust every log or schema page. Optional deeper exploration and unavailable metadata are not mandatory gaps. Partial means a genuine blocker, an essential unresolved question, or an actual resource limit. Give a concise evidence-based summary.',
    schema: {
      type: 'object',
      properties: {
        outcome: { type: 'string', enum: ['learned', 'nothing_new', 'partial'] },
        summary: { type: 'string' },
        coverageComplete: { type: 'boolean' },
        remainingGaps: { type: 'array', items: { type: 'string' } },
        dimensionReview: {
          type: 'array',
          description:
            'One entry per observed namespace and knowledge dimension (entities, dependencies, infrastructure, technologies, schema). status: learned (saved this run), already_known (stored KIs already cover it), unobservable (checked the relevant signals and fields; say which), unexplored (not investigated). unexplored entries are carried over as gaps and make the run partial.',
          items: {
            type: 'object',
            properties: {
              namespace: boundedString(255),
              dimension: { type: 'string', enum: [...KNOWLEDGE_DIMENSIONS] },
              status: { type: 'string', enum: [...DIMENSION_STATUSES] },
              basis: boundedString(300),
            },
            required: ['namespace', 'dimension', 'status', 'basis'],
          },
        },
      },
      required: ['outcome', 'summary', 'coverageComplete', 'remainingGaps', 'dimensionReview'],
    },
  },
};

const signature = (value: object): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const field = (name: string): string => '`' + name.replaceAll('`', '``') + '`';
const identityFields = [
  'service.name',
  'resource.attributes.service.name',
  'service_name',
  'service.namespace',
  'resource.attributes.service.namespace',
  'namespace',
  'service.version',
  'resource.attributes.service.version',
  'deployment.environment.name',
  'resource.attributes.deployment.environment.name',
  'deployment.environment',
  'resource.attributes.deployment.environment',
  'kubernetes.namespace',
  'resource.attributes.k8s.namespace.name',
];

const infrastructureField = (name: string): boolean =>
  /(^|\.)(k8s|kubernetes|host|cloud|container)(\.|_)/.test(name)
    ? /(^|[._])(name|id|uid|ip|ips|address|hostname|namespace|arch|architecture|version|provider|platform|region|zone|type|full)$|\.image(\.|$)|container_(id|name)$/.test(
        name
      )
    : /(^|[._])(hostname|host_id|host_name|server_ip|client_ip|source_ip|destination_ip)$|(^|\.)(server|client|source|destination|network|net|service)\.(ip|address|local\.ip|peer\.ip)$/.test(
        name
      );

export const technologyField = (name: string): boolean =>
  /(^|\.)(telemetry\.(sdk|distro|auto)\.(name|language|version)|process\.runtime\.(name|version|description)|service\.language\.(name|version)|service\.framework\.(name|version)|webengine\.(name|version))$/.test(
    name
  ) || /^(scope|instrumentation_scope)\.(name|version)$/.test(name);

export const peerField = (name: string): boolean =>
  /(^|\.)(peer\.service|server\.address|net\.peer\.name|network\.peer\.address|db\.system(\.name)?|db\.namespace|messaging\.system|messaging\.destination\.name|rpc\.system|rpc\.service|feature_flag\.provider\.name|feature_flag\.provider_name|url\.domain|http\.host|upstream\.(host|addr|address|cluster|service\.name)|(?:downstream|destination)\.service\.name|gen_ai\.(system|provider\.name))$/.test(
    name
  ) || /(^|\.)[a-z0-9]+(_[a-z0-9]+)*_(addr|address|url|host|endpoint)$/.test(name);

type FollowUpFeature = Pick<
  BaseFeature,
  'id' | 'type' | 'subtype' | 'evidence' | 'filter' | 'properties'
>;

/** Saved KIs that are persisted but still thin: no evidence, a service without a filter, or a dependency target without an entity. */
export const followUpForSavedFeatures = (
  saved: FollowUpFeature[],
  known: FollowUpFeature[] = [],
  observedServices: string[] = []
) => {
  const withoutEvidence = saved.filter((item) => !item.evidence?.length).map((item) => item.id);
  const servicesWithoutFilter = saved
    .filter((item) => item.type === 'entity' && item.subtype === 'service' && !item.filter)
    .map((item) => item.id);
  const entityNames = new Set(
    [...known, ...saved]
      .filter((item) => item.type === 'entity')
      .map((item) => entityName(item)?.toLowerCase())
      .filter(Boolean)
  );
  const targetsWithoutEntity = [
    ...new Set(
      saved
        .filter((item) => item.type === 'dependency')
        .map((item) => String(item.properties?.target ?? ''))
        .filter((target) => target && !entityNames.has(target.toLowerCase()))
    ),
  ];
  const servicesWithoutEntity = [
    ...new Set(observedServices.filter((name) => name && !entityNames.has(name.toLowerCase()))),
  ];
  if (
    !withoutEvidence.length &&
    !servicesWithoutFilter.length &&
    !targetsWithoutEntity.length &&
    !servicesWithoutEntity.length
  )
    return undefined;
  return {
    withoutEvidence,
    servicesWithoutFilter,
    targetsWithoutEntity,
    servicesWithoutEntity,
    nextAction:
      'These records are saved. Refine them in a later upsert: pass evidence_refs from the rows that support each record (the tool copies the observed evidence and document IDs), and give each emitting service a filter of equalities on the actual service name and namespace columns with the observed values, e.g. {"and":[{"field":"resource.attributes.service.name","eq":"cart"},{"field":"resource.attributes.service.namespace","eq":"shop"}]}. Save an entity for each dependency target without one (database, cache, message_queue or service for an external API), with the dependency evidence; silent or inferred components keep no filter. servicesWithoutEntity are services that emitted in the first-look service inventory but have no entity yet, often rare emitters: save a service entity for each with the evidence_refs of its firstLook.services row.',
  };
};

const CONTRACT_SUBTYPES: Record<string, ReadonlySet<string>> = {
  entity: new Set([
    'service',
    'database',
    'message_queue',
    'cache',
    'api_gateway',
    'load_balancer',
    'storage',
  ]),
  infrastructure: new Set([
    'cloud_deployment',
    'container_orchestration',
    'operating_system',
    'networking',
  ]),
  technology: new Set([
    'programming_language',
    'web_server',
    'database_engine',
    'logging_library',
    'framework',
  ]),
  dependency: new Set(['service_dependency', 'database_connection', 'api_integration']),
  schema: new Set(['ecs', 'otel', 'custom']),
};
const SUBTYPE_ALIASES: Record<string, Record<string, string>> = {
  entity: {
    worker: 'service',
    job: 'service',
    consumer: 'service',
    external_service: 'service',
    broker: 'message_queue',
    proxy: 'api_gateway',
  },
  infrastructure: {
    container: 'container_orchestration',
    container_runtime: 'container_orchestration',
    kubernetes_cluster: 'container_orchestration',
    kubernetes_namespace: 'container_orchestration',
    kubernetes_node: 'container_orchestration',
    kubernetes_workload: 'container_orchestration',
    kubernetes_pod: 'container_orchestration',
    host: 'operating_system',
    os: 'operating_system',
    network_endpoint: 'networking',
    network: 'networking',
    cloud_resource: 'cloud_deployment',
    cloud: 'cloud_deployment',
  },
  technology: {
    runtime: 'programming_language',
    language: 'programming_language',
    telemetry_agent: 'framework',
    instrumentation_library: 'framework',
    sdk: 'framework',
    library: 'framework',
    http_client: 'framework',
    rpc_framework: 'framework',
    message_broker: 'database_engine',
    cache_engine: 'database_engine',
    database: 'database_engine',
    proxy: 'web_server',
  },
  dependency: {
    messaging: 'service_dependency',
    message_queue: 'service_dependency',
    http: 'service_dependency',
    grpc: 'service_dependency',
    rpc: 'service_dependency',
    cache: 'database_connection',
    cache_connection: 'database_connection',
    datastore: 'database_connection',
    external_api: 'api_integration',
    external_service: 'api_integration',
    third_party: 'api_integration',
  },
  schema: {},
};

/** Maps finer subtypes onto the shared KI contract; the finer kind is kept in properties.kind. */
export const normalizeSubtype = (
  type: string,
  subtype: string,
  properties: Record<string, unknown>
): { subtype: string; properties: Record<string, unknown> } => {
  const allowed = CONTRACT_SUBTYPES[type];
  if (!allowed || allowed.has(subtype)) return { subtype, properties };
  const mapped = SUBTYPE_ALIASES[type]?.[subtype] ?? (type === 'schema' ? 'custom' : undefined);
  if (!mapped) return { subtype, properties };
  return { subtype: mapped, properties: { kind: subtype, ...properties } };
};

const DOCUMENT_ROW_KEYS_IGNORED = new Set(['count', 'traces', 'size', 'link', 'services']);

/** Re-reads the source's own FROM target with METADATA _id to cite real documents behind an evidence row. */
interface EmitterWitness {
  window: string;
  predicate: string;
  checkedAt: number;
}

export const documentIdQuery = (
  sourceEsql: string,
  referenceQuery: string,
  row: Record<string, string>,
  columns: ReadonlySet<string>,
  emitter?: EmitterWitness
): string | undefined => {
  const match = /^\s*FROM\s+([^|]+?)\s*(\|[\s\S]*)?$/i.exec(sourceEsql);
  if (!match) return undefined;
  let from = match[1].trim();
  if (/\bMETADATA\b/i.test(from)) {
    if (!/\b_id\b/.test(from)) from = `${from}, _id`;
  } else from = `${from} METADATA _id`;
  const rest = match[2]?.trim();
  const window =
    emitter?.window ??
    /WHERE `@timestamp` >= NOW\(\) - \d+ minutes(?: AND `@timestamp` < NOW\(\) - \d+ minutes)?/.exec(
      referenceQuery
    )?.[0];
  if (!window) return undefined;
  const conditions = Object.entries(row)
    .filter(
      ([key, value]) =>
        columns.has(key) &&
        !DOCUMENT_ROW_KEYS_IGNORED.has(key) &&
        !key.startsWith('_') &&
        key !== '@timestamp' &&
        value !== '' &&
        value.length <= 1000 &&
        !/[\u0000-\u0008\u000b-\u001f]/.test(value)
    )
    .slice(0, 6)
    .map(([key, value]) => `TO_STRING(${field(key)}) == ${JSON.stringify(value)}`);
  if (emitter) {
    const at = `TO_DATETIME(${JSON.stringify(new Date(emitter.checkedAt).toISOString())})`;
    return `FROM ${from}${rest ? ` ${rest}` : ''} | ${window.replaceAll(
      'NOW()',
      at
    )} AND \`@timestamp\` <= ${at} | WHERE ${emitter.predicate} | KEEP _id | LIMIT 3`;
  }
  if (!conditions.length) return undefined;
  return `FROM ${from}${rest ? ` ${rest}` : ''} | ${window} | WHERE ${conditions.join(
    ' AND '
  )} | KEEP _id | LIMIT 3`;
};

const servicesNamed = (properties: Record<string, unknown>): string[] => {
  const values = [properties.services, properties.service_name, properties.service].flatMap(
    (value) => (Array.isArray(value) ? value : [value])
  );
  return values.filter((value): value is string => typeof value === 'string' && value !== '');
};

/** Service entities that should carry the language a technology KI attributes to them. */
export const languagePatches = (
  technologies: Array<Pick<BaseFeature, 'type' | 'subtype' | 'title' | 'properties'>>,
  entities: BaseFeature[]
): BaseFeature[] => {
  const languageByService = new Map<string, string>();
  for (const technology of technologies) {
    if (technology.type !== 'technology' || technology.subtype !== 'programming_language') continue;
    const language = String(technology.properties.name ?? technology.title ?? '').trim();
    if (!language) continue;
    for (const service of servicesNamed(technology.properties))
      if (!languageByService.has(service.toLowerCase()))
        languageByService.set(service.toLowerCase(), language);
  }
  return entities.flatMap((entity) => {
    if (entity.type !== 'entity' || entity.subtype !== 'service' || entity.properties.language)
      return [];
    const language = languageByService.get(String(entity.properties.name ?? '').toLowerCase());
    return language ? [{ ...entity, properties: { ...entity.properties, language } }] : [];
  });
};

const LANGUAGE_COLUMN = /(^|\.)(telemetry\.sdk\.language|service\.language\.name)$/;
const RUNTIME_COLUMN = /(^|\.)process\.runtime\.name$/;
/** Runtime names that identify one language; others (PHP's "cli", for example) say nothing. */
const RUNTIME_LANGUAGES: Record<string, string> = {
  nodejs: 'nodejs',
  node: 'nodejs',
  cpython: 'python',
  pypy: 'python',
  go: 'go',
  gc: 'go',
  '.net': 'dotnet',
  'openjdk runtime environment': 'java',
  'java(tm) se runtime environment': 'java',
  ruby: 'ruby',
  jruby: 'ruby',
};

/** Language each emitting service reports about itself in technology inventory rows. */
export const languagesFromRows = (rows: Array<Record<string, string>>): Map<string, string> => {
  const languages = new Map<string, string>();
  for (const row of rows) {
    const service = rowIdentity(row).name?.toLowerCase();
    if (!service || languages.has(service)) continue;
    const column = Object.keys(row).find((key) => LANGUAGE_COLUMN.test(key) && row[key]);
    const runtime = Object.keys(row).find((key) => RUNTIME_COLUMN.test(key) && row[key]);
    const language = column
      ? row[column]
      : runtime
      ? RUNTIME_LANGUAGES[row[runtime].trim().toLowerCase()]
      : undefined;
    if (language) languages.set(service, language);
  }
  return languages;
};

const NAMESPACE_COLUMNS = [
  'resource.attributes.service.namespace',
  'service.namespace',
  'namespace',
];

/** Filter for an emitting service entity, built from the identity equalities in its own evidence. */
export const filterFromEvidence = (entity: BaseFeature): BaseFeature['filter'] | undefined => {
  if (entity.type !== 'entity' || entity.subtype !== 'service' || entity.filter) return undefined;
  const name = String(entity.properties.name ?? '');
  const namespace = String(entity.properties.service_namespace ?? '');
  const equalities = (entity.evidence ?? []).map((item) => {
    const separator = item.indexOf('=');
    return separator > 0 ? [item.slice(0, separator), item.slice(separator + 1)] : ['', ''];
  });
  const service = equalities.find(
    ([key, value]) => SERVICE_NAME_COLUMNS.includes(key) && name !== '' && value === name
  );
  if (!service) return undefined;
  const scope = equalities.find(
    ([key, value]) => NAMESPACE_COLUMNS.includes(key) && (namespace === '' || value === namespace)
  );
  const serviceCondition = { field: service[0], eq: service[1] };
  return (
    scope ? { and: [serviceCondition, { field: scope[0], eq: scope[1] }] } : serviceCondition
  ) as BaseFeature['filter'];
};

/** Programming language KIs for languages recorded on service entities but not yet named by any technology KI. */
export const languageTechnologies = (features: BaseFeature[]): BaseFeature[] => {
  const named = new Set(
    features
      .filter((item) => item.type === 'technology' && !item.meta?.derived_from_entities)
      .flatMap((item) => [item.properties.name, item.properties.language, item.title])
      .map((value) => String(value ?? '').toLowerCase())
      .filter(Boolean)
  );
  const byLanguage = new Map<string, BaseFeature[]>();
  for (const entity of features) {
    if (entity.type !== 'entity' || entity.subtype !== 'service') continue;
    const language = String(entity.properties.language ?? '').trim();
    if (!language || named.has(language.toLowerCase())) continue;
    byLanguage.set(language, [...(byLanguage.get(language) ?? []), entity]);
  }
  return [...byLanguage.entries()].map(([language, entities]) => {
    const namespaces = [
      ...new Set(entities.map((item) => String(item.properties.service_namespace ?? ''))),
    ].filter(Boolean);
    return {
      id: `technology-language-${language.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`,
      type: 'technology',
      subtype: 'programming_language',
      title: `${language} services`,
      description: `Programming language ${language}, as each listed service reports it in its own telemetry (SDK or service language attributes) and as recorded on its service entity.`,
      properties: {
        name: language,
        language,
        services: entities.map((item) => String(item.properties.name)).sort(),
        ...(namespaces.length === 1 ? { service_namespace: namespaces[0] } : {}),
      },
      confidence: Math.min(...entities.map((item) => item.confidence)),
      evidence: [...new Set(entities.flatMap((item) => item.evidence ?? []))].slice(0, 5),
      evidence_doc_ids: [...new Set(entities.flatMap((item) => item.evidence_doc_ids ?? []))].slice(
        0,
        3
      ),
      tags: [],
      meta: { derived_from_entities: entities.map((item) => item.id) },
    } as BaseFeature;
  });
};

const PLACEHOLDER_NAME = /\b(unspecified|unknown|unidentified|unresolved|inferred|generic|n\/a)\b/i;
const ADDRESS_NAME = /^(\d{1,3}\.){3}\d{1,3}(:\d+)?$|^\[?[0-9a-f:]+\]?:\d+$/i;

/** Why a component name cannot identify a component: an address, a placeholder or a descriptive phrase. */
export const componentNameProblem = (name: string): string | undefined => {
  const value = name.trim();
  if (!value) return undefined;
  if (ADDRESS_NAME.test(value))
    return `"${value}" is a network address, not a component. Use the service or cluster name the same evidence carries (for example an Envoy upstream cluster), or leave the target as a gap.`;
  if (PLACEHOLDER_NAME.test(value))
    return `"${value}" is a placeholder. Name the component only when the evidence identifies it (product, host or service name); otherwise report it as a gap.`;
  if (/\s/.test(value))
    return `"${value}" is a description, not an identifier. Use the short lowercase product, host or service name as observed (for example valkey, postgresql, kafka) and keep the description in description.`;
  return undefined;
};

/** Name problems for an entity's name or a dependency's source/target. */
export const featureNameProblem = (
  feature: Pick<BaseFeature, 'type' | 'properties'>
): string | undefined => {
  const names =
    feature.type === 'entity'
      ? [feature.properties.name]
      : feature.type === 'dependency'
      ? [feature.properties.source, feature.properties.target]
      : [];
  for (const name of names)
    if (typeof name === 'string') {
      const problem = componentNameProblem(name);
      if (problem) return problem;
    }
  return undefined;
};

const SERVICE_NAME_COLUMNS = ['resource.attributes.service.name', 'service.name', 'service_name'];
const TRACE_ID_COLUMNS = ['trace.id', 'trace_id', 'attributes.trace_id', 'traceId'];

/** Services that log under the same trace, as sorted sets of two to four services. */
export const traceLinksQuery = (
  sourceView: string,
  columns: readonly string[],
  window: string,
  scope: string
): string | undefined => {
  const services = SERVICE_NAME_COLUMNS.filter((name) => columns.includes(name));
  const trace = TRACE_ID_COLUMNS.find((name) => columns.includes(name));
  if (!services.length || !trace) return undefined;
  const service =
    services.length > 1 ? `COALESCE(${services.map(field).join(', ')})` : field(services[0]);
  return `FROM ${sourceView} | ${window} | ${scope}WHERE ${field(
    trace
  )} IS NOT NULL | EVAL trace_service = ${service} | WHERE trace_service IS NOT NULL | STATS services = VALUES(trace_service) BY trace_key = ${field(
    trace
  )} | EVAL size = MV_COUNT(services) | WHERE size >= 2 AND size <= 4 | EVAL link = MV_CONCAT(MV_SORT(services), " + ") | STATS traces = COUNT(*) BY link, size | SORT traces DESC | LIMIT 50`;
};

const compactResourceRow = (row: Record<string, string>): Record<string, string> => {
  const seen = new Set<string>();
  const rank = (key: string) =>
    key.startsWith('resource.attributes.') ? 0 : key.startsWith('attributes.') ? 1 : 2;
  return Object.fromEntries(
    Object.entries(row)
      .filter(([, value]) => value !== '')
      .sort(([left], [right]) => rank(left) - rank(right))
      .filter(([key, value]) => {
        const identity =
          key
            .replace(/^(resource\.attributes\.|attributes\.)/, '')
            .replace(/^container_(id|name)$/, 'container.$1') +
          '=' +
          value;
        if (seen.has(identity)) return false;
        seen.add(identity);
        return true;
      })
  );
};

const categorizeFirst = (pipeline: string): string =>
  pipeline.replace(
    /(\bSTATS\s+[^|]*?\bBY\s+)([^|]+)/gi,
    (statement, prefix: string, grouping: string) => {
      const items: string[] = [];
      let depth = 0;
      let quoted = '';
      let start = 0;
      for (let index = 0; index < grouping.length; index++) {
        const char = grouping[index];
        if (quoted) {
          if (char === quoted && grouping[index - 1] !== '\\') quoted = '';
        } else if (['"', "'", '`'].includes(char)) quoted = char;
        else if (char === '(') depth++;
        else if (char === ')') depth--;
        else if (char === ',' && depth === 0) {
          items.push(grouping.slice(start, index).trim());
          start = index + 1;
        }
      }
      items.push(grouping.slice(start).trim());
      const category = items.findIndex((item) => /^(?:[\w]+\s*=\s*)?CATEGORIZE\s*\(/i.test(item));
      if (category <= 0) return statement;
      return `${prefix}${[items[category], ...items.filter((_, index) => index !== category)].join(
        ', '
      )} `;
    }
  );

export class ExplorationToolSession {
  private readonly sourcesSnapshotAt = new Date().toISOString();
  readonly pendingCheckpoints: Record<string, ExplorationCheckpoint> = {};
  readonly examined = new Set<string>();
  private observations = new Map<string, Array<Record<string, string>>>();
  private references = new Map<
    string,
    {
      sourceId: string;
      row: Record<string, string>;
      query: string;
      checkedAt: number;
      raw?: { columns: estypes.EsqlEsqlColumnInfo[]; values: estypes.FieldValue[] };
      emitter?: EmitterWitness;
    }
  >();
  private infrastructureInventories = new Map<
    string,
    {
      fields: string[];
      rows: Array<Record<string, string>>;
      rowRefs: string[];
      query: string;
      truncated: boolean;
    }
  >();
  private patternInventories = new Map<
    string,
    Awaited<ReturnType<typeof getSigEventsLogPatternsEsql>>
  >();
  private sourceSchemas = new Map<string, Awaited<ReturnType<typeof getEsqlColumnSchema>>>();
  private documentIds = new Map<string, Set<string>>();
  private evidenceQueries = new Map<string, Set<string>>();
  private unhealthy = new Set<string>();
  private failures = new Map<string, number>();
  blocked = false;
  needsServiceEntities = false;
  finished = false;

  constructor(
    private server: SignificantEventsServer,
    private clients: RouteHandlerScopedClients,
    private request: KibanaRequest,
    private run: ExplorationRun,
    private sources: NightshiftSource[],
    private checkpoints: Record<string, ExplorationCheckpoint>,
    private signal: AbortSignal
  ) {}

  private source(id: string): NightshiftSource {
    const source = this.sources.find((item) => item.id === id && item.enabled);
    if (!source)
      throw new Error(
        `Source ${id} is not enabled for detection in this space. Enabled source IDs: ${this.sources
          .filter((item) => item.enabled)
          .map((item) => item.id)
          .join(', ')}`
      );
    return source;
  }

  public getEvidenceChecks(
    sourceId: string,
    refs: string[]
  ): Array<{ query: string; row: Record<string, string>; checkedAt: number }> {
    return refs.map((id) => {
      const entry = this.references.get(id);
      if (!entry || entry.sourceId !== sourceId)
        throw new Error('Evidence reference must belong to this source and run');
      return { query: entry.query, row: entry.row, checkedAt: entry.checkedAt };
    });
  }

  public getEvidenceRows(sourceId: string, refs: string[]): EvidenceCell[][] {
    return refs.map((id) => {
      const entry = this.references.get(id);
      if (!entry || entry.sourceId !== sourceId)
        throw new Error('Evidence reference must belong to this source and run');
      const raw = entry.raw;
      if (raw)
        return raw.columns.map(({ name, type }, index) => ({
          name,
          type,
          value: raw.values[index],
        }));
      return Object.entries(entry.row).map(([name, value]) => ({
        name,
        type: name === '@timestamp' ? 'date' : 'keyword',
        value,
      }));
    });
  }

  private record(
    sourceId: string,
    rows: Array<Record<string, string>>,
    query: string,
    raw?: Pick<estypes.EsqlQueryResponse, 'columns' | 'values'>
  ): string[] {
    this.observations.set(
      sourceId,
      [...(this.observations.get(sourceId) ?? []), ...rows].slice(-5000)
    );
    const ids = this.documentIds.get(sourceId) ?? new Set<string>();
    for (const row of rows) if (row._id) ids.add(row._id);
    this.documentIds.set(sourceId, ids);
    const queries = this.evidenceQueries.get(sourceId) ?? new Set<string>();
    queries.add(query);
    this.evidenceQueries.set(sourceId, queries);
    return rows.map((row, index) => {
      const id = `r${this.references.size + 1}`;
      this.references.set(id, {
        sourceId,
        row,
        query,
        checkedAt: Date.now(),
        raw: raw && { columns: raw.columns, values: raw.values[index] },
      });
      return id;
    });
  }

  private observedEntities(): ObservedEntity[] {
    return [...this.observations.values()]
      .flat()
      .map(rowIdentity)
      .filter((entity) => entity.name !== '')
      .filter(
        (entity, index, all) =>
          all.findIndex(
            (item) => item.name === entity.name && item.namespace === entity.namespace
          ) === index
      );
  }

  private containerServices(containerId: string): string[] {
    return [
      ...new Set(
        [...this.observations.values()]
          .flat()
          .filter((row) =>
            [
              row['attributes.container_id'],
              row.container_id,
              row['container.id'],
              row['resource.attributes.container.id'],
            ].includes(containerId)
          )
          .map(rowIdentity)
          .filter((entity) => entity.name)
          .map((entity) => `${entity.namespace}/${entity.name}`)
      ),
    ];
  }

  private async infrastructureInventory(
    source: NightshiftSource,
    columns: string[],
    search: string | undefined,
    lookbackMinutes: number,
    endOffsetMinutes: number,
    serviceNames?: string[],
    serviceNamespace?: string
  ) {
    const scope = buildServiceScopeFilter(columns, serviceNames, serviceNamespace);
    const key = JSON.stringify([source.id, lookbackMinutes, endOffsetMinutes, search, scope]);
    const cached = this.infrastructureInventories.get(key);
    if (cached) return cached;
    const keywords = search?.toLowerCase().split('|').filter(Boolean) ?? [];
    const fields = columns.filter(
      (name) =>
        infrastructureField(name) &&
        (!keywords.length || keywords.some((keyword) => name.toLowerCase().includes(keyword)))
    );
    if (!fields.length) return { fields, rows: [], rowRefs: [], query: '', truncated: false };
    const identity = [
      ['resource.attributes.service.name', 'service.name', 'service_name'],
      ['resource.attributes.service.namespace', 'service.namespace', 'namespace'],
    ].flatMap((options) => {
      return options.filter((option) => columns.includes(option));
    });
    identity.push(
      ...['attributes.fluent.tag', 'fluent.tag', 'data_stream.dataset'].filter((name) =>
        columns.includes(name)
      )
    );
    const query = `FROM ${source.view_name}${
      columns.includes('@timestamp')
        ? ` | ${sourceTimeWindow(lookbackMinutes, endOffsetMinutes)}`
        : ''
    } | ${scope}WHERE ${fields
      .map((name) => `${field(name)} IS NOT NULL`)
      .join(' OR ')} | STATS count=COUNT(*) BY ${[...identity, ...fields]
      .map(field)
      .join(', ')} | LIMIT 501`;
    const response = await this.clients.streamDataEsClient.esql.query(
      { query },
      { signal: this.signal, requestTimeout: 30000 }
    );
    if (response.is_partial)
      throw new Error('Telemetry query returned partial results. Narrow the scope and retry.');
    const rawRows = response.values.map((values) =>
      Object.fromEntries(
        response.columns.map((column, index) => [
          column.name,
          values[index] === null ? '' : String(values[index]),
        ])
      )
    );
    const groups = new Map<string, Record<string, string>>();
    for (const row of rawRows) {
      const resolved = rowIdentity(row);
      const canonical = { ...row };
      delete canonical.count;
      for (const identityField of [
        'resource.attributes.service.name',
        'service.name',
        'service_name',
      ])
        if (identityField in canonical) canonical[identityField] = resolved.name;
      const groupKey = JSON.stringify(compactResourceRow(canonical));
      const prior = groups.get(groupKey);
      if (!prior) groups.set(groupKey, row);
      else {
        const count = String(Number(prior.count) + Number(row.count));
        const representative =
          row['resource.attributes.service.name'] === resolved.name ? row : prior;
        groups.set(groupKey, { ...representative, count });
      }
    }
    const rows = [...groups.values()];
    rows.sort((left, right) =>
      JSON.stringify(
        Object.fromEntries(Object.entries(left).filter(([name]) => name !== 'count'))
      ).localeCompare(
        JSON.stringify(
          Object.fromEntries(Object.entries(right).filter(([name]) => name !== 'count'))
        )
      )
    );
    const inventory = {
      fields,
      rows,
      rowRefs: this.record(source.id, rows, query),
      query,
      truncated: rawRows.length > 500,
    };
    this.infrastructureInventories.set(key, inventory);
    return inventory;
  }

  private documentIdsByReference = new Map<string, string[]>();
  readonly observedPeerLinks = new Map<string, DirectedPeer>();
  private firstLookSources = new Set<string>();
  private emissionInventories = new Set<string>();
  private currentEmitters = new Map<
    string,
    { sourceId: string; name: string; namespace: string; evidenceRef: string }
  >();

  public get emittingServices() {
    return [...this.currentEmitters.values()];
  }
  private volumeProbedSources = new Set<string>();
  private exceptionWindowMinutes = new Map<string, number>();
  /** Per source: service name (lower case) to the language its own telemetry reports. */
  private reportedLanguages = new Map<string, Map<string, string>>();

  /** Per source: every service seen emitting in the first-look service inventory. */
  private observedServices = new Map<string, Set<string>>();

  /** Emitting services in the explicitly selected window, rarest first. */
  private async serviceInventory(
    source: NightshiftSource,
    args: z.infer<typeof sourceQuerySchema>
  ): Promise<object> {
    const columns = new Set<string>();
    for (const [key, schema] of this.sourceSchemas.entries())
      if (key.startsWith(`${source.id}:`)) for (const column of schema) columns.add(column.name);
    const services = SERVICE_NAME_COLUMNS.filter((name) => columns.has(name));
    if (!services.length) {
      const workloadFields = mappedWorkloadFields([...columns]);
      if (!workloadFields.length)
        return { services: [], note: 'No service or workload identity in the loaded schema.' };
      const guidance =
        'Save observed workloads as infrastructure/kubernetes_workload KIs with the actual workload name, namespace when known, and the evidenceRef from its group. The original field identifies the resource kind. A service identity or a directed call requires separate evidence.';
      const workloads = await this.groupedFieldInventory(
        source,
        [...columns],
        [...workloadFields, ...mappedKubernetesFields([...columns], ['k8s.namespace.name'])],
        args,
        { noFields: guidance, found: guidance, empty: 'No emitting workloads in this interval.' }
      );
      if (!args.endOffsetMinutes && args.lookbackMinutes <= 3)
        this.emissionInventories.add(source.id);
      return { services: [], workloads };
    }
    const namespaces = NAMESPACE_COLUMNS.filter((name) => columns.has(name));
    const expression = (names: string[]) =>
      names.length === 1 ? field(names[0]) : `COALESCE(${names.map(field).join(', ')})`;
    // Keep the emitter census exact while surfacing sparse warnings lost in sampled log text.
    const levels = ['log.level', 'severity_text', 'log.severity_text'].filter((name) =>
      columns.has(name)
    );
    const log = sourceLogExpression([...columns]);
    const triage =
      levels.length > 0 && Boolean(log) && !args.endOffsetMinutes && args.lookbackMinutes <= 3;
    const currentLog =
      source.type === 'logs' && !args.endOffsetMinutes && args.lookbackMinutes <= 3;
    const structuredStatus = [
      'http.response.status_code',
      'attributes.http.response.status_code',
      'http.status_code',
      'attributes.http.status_code',
    ].filter((name) => columns.has(name));
    // Parsing access lines is only warranted for a window inside the measured low-volume budget.
    const parseAccess =
      currentLog &&
      !!log &&
      (this.exceptionWindowMinutes.get(source.id) ?? 0) >= args.lookbackMinutes;
    const http = currentLog && (structuredStatus.length > 0 || parseAccess);
    const statusFields = structuredStatus.map((name) => `TO_INTEGER(${field(name)})`);
    if (parseAccess)
      statusFields.push(
        'CASE(ns_access_method IN ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "CONNECT", "TRACE") AND ns_access_code RLIKE "[1-5][0-9]{2}", TO_INTEGER(ns_access_code))'
      );
    const gatherStatus = http
      ? (parseAccess
          ? `| DISSECT ${log} """%{}"%{ns_access_method} %{} HTTP/%{}" %{ns_access_code} %{}""" `
          : '') +
        `| EVAL ns_http_status=${
          statusFields.length === 1 ? statusFields[0] : `COALESCE(${statusFields.join(', ')})`
        } `
      : '';
    const censusWindow = sourceTimeWindow(args.lookbackMinutes, args.endOffsetMinutes);
    const lookback =
      triage || http
        ? Math.max(args.lookbackMinutes, this.exceptionWindowMinutes.get(source.id) ?? 0)
        : args.lookbackMinutes;
    const recent =
      triage || http ? ` WHERE @timestamp >= NOW() - ${args.lookbackMinutes} minutes` : '';
    const exceptionStats = triage
      ? [
          ['warning', '"warn", "warning"'],
          ['error', '"error", "critical", "fatal", "severe", "alert", "emerg", "panic"'],
        ].flatMap(([name, values]) => {
          const predicate = ` WHERE level IN (${values})`;
          return [
            `${name}_records=COUNT(*)${predicate}`,
            `latest_${name}=MAX(@timestamp)${predicate}`,
            `${name}_example=LAST(LEFT(${log}, 300), @timestamp)${predicate}`,
          ];
        })
      : [];
    const query = `FROM ${source.view_name} | ${
      triage || http ? sourceTimeWindow(lookback, 0) : censusWindow
    } ${
      triage ? `| EVAL level=TO_LOWER(TO_STRING(${expression(levels)})) ` : ''
    }${gatherStatus}| STATS ${[
      `count=COUNT(*)${recent}`,
      ...exceptionStats,
      ...(http
        ? [
            'http_responses=COUNT(*) WHERE ns_http_status >= 100 AND ns_http_status < 600',
            'http_5xx=COUNT(*) WHERE ns_http_status >= 500 AND ns_http_status < 600',
            'latest_http_5xx=MAX(@timestamp) WHERE ns_http_status >= 500 AND ns_http_status < 600',
          ]
        : []),
    ].join(', ')} BY service_name=${expression(services)}${
      namespaces.length ? `, namespace=${expression(namespaces)}` : ''
    } | WHERE service_name IS NOT NULL AND count > 0 | SORT count ASC, service_name ASC | LIMIT 201`;
    const response = await this.clients.streamDataEsClient.esql.query(
      { query },
      { signal: this.signal, requestTimeout: 30000 }
    );
    if (response.is_partial)
      throw new Error('Emitting service inventory is partial; narrow its window.');
    const rows = response.values.map((values) =>
      Object.fromEntries(
        response.columns
          .map((column, index): [string, string] => [
            column.name,
            values[index] === null ? '' : String(values[index]),
          ])
          .filter(([, value]) => value !== '')
      )
    );
    const refs = this.record(source.id, rows, query);
    const observed = this.observedServices.get(source.id) ?? new Set<string>();
    for (const [index, row] of rows.slice(0, 200).entries()) {
      const identity = rowIdentity(row);
      if (!identity.name) continue;
      // The inventory projects service_name/namespace aliases. Resolve document witnesses
      // with the identical mapped grouping expressions and the original census interval.
      const reference = this.references.get(refs[index]);
      if (reference) {
        const conditions = [`${expression(services)} == ${JSON.stringify(identity.name)}`];
        if (namespaces.length) {
          conditions.push(
            row.namespace
              ? `${expression(namespaces)} == ${JSON.stringify(row.namespace)}`
              : `${expression(namespaces)} IS NULL`
          );
        }
        reference.emitter = {
          window: censusWindow,
          predicate: conditions.join(' AND '),
          checkedAt: reference.checkedAt,
        };
      }
      observed.add(identity.name);
      if (!args.endOffsetMinutes && args.lookbackMinutes <= 3) {
        this.currentEmitters.set(JSON.stringify([source.id, identity.name, identity.namespace]), {
          sourceId: source.id,
          ...identity,
          evidenceRef: refs[index],
        });
      }
    }
    if (!args.endOffsetMinutes && args.lookbackMinutes <= 3)
      this.emissionInventories.add(source.id);
    this.observedServices.set(source.id, observed);
    return {
      window: { lookbackMinutes: args.lookbackMinutes, endOffsetMinutes: args.endOffsetMinutes },
      query,
      ...(http && {
        httpOutcomeLookbackMinutes: lookback,
        httpOutcomeNote:
          'HTTP response observations include structured status codes and, when the measured volume permits, standard HTTP access lines. Check even sparse 5xx records against the same operation in an ordinary window. Retries, duplicate logging and non-access logs limit denominator and cause claims.',
      }),
      ...(triage && {
        exceptionLookbackMinutes: lookback,
        interpretation:
          'Warning/error counts are unsampled log records over this interval. Inspect the examples, including sparse services; measure the affected operation and compare a normal window before declaring impact. The count column covers the shorter emitter census.',
      }),
      ...((http || triage) && {
        failureLeads: rows
          .slice(0, 200)
          .flatMap((row, i) =>
            Number(row.http_5xx) > 0 ||
            Number(row.error_records) > 0 ||
            Number(row.warning_records) > 0
              ? [
                  {
                    service: row.service_name,
                    namespace: row.namespace,
                    responses5xx: Number(row.http_5xx) || 0,
                    errorRecords: Number(row.error_records) || 0,
                    warningRecords: Number(row.warning_records) || 0,
                    warningExample: row.warning_example?.slice(0, 240),
                    errorExample: row.error_example?.slice(0, 240),
                    ref: refs[i],
                  },
                ]
              : []
          )
          .sort(
            (a, b) =>
              Number(b.responses5xx > 0) - Number(a.responses5xx > 0) ||
              b.errorRecords - a.errorRecords ||
              b.warningRecords - a.warningRecords
          )
          .slice(0, 8),
        failureLeadGuidance:
          'Check failing operations before surveying successful emitters. Use a short unsampled read of the failing caller operation and a plausible originating service’s own error. Correlate by request, named call or matching operation and timing. Read a warning for the actual operation outcome. Log level alone cannot establish impact.',
      }),
      services: rows.slice(0, 200).map((row, index) => ({ ...row, ref: refs[index] })),
      truncated: rows.length > 200,
    };
  }

  private async firstLook(
    source: NightshiftSource,
    args: z.infer<typeof sourceQuerySchema>
  ): Promise<object> {
    const look: Record<string, object> = {};
    try {
      look.services = await this.serviceInventory(source, args);
    } catch (error) {
      look.services = { error: error instanceof Error ? error.message : String(error) };
    }
    for (const template of ['technology', 'peers'] as const)
      try {
        look[template] = await this.querySource(source, {
          ...args,
          template,
          offset: 0,
          maxRows: 30,
        });
      } catch (error) {
        look[template] = { error: error instanceof Error ? error.message : String(error) };
      }
    return look;
  }

  /** Up to three real document IDs behind the given evidence references, re-read from the source. */
  private async resolveDocumentIds(source: NightshiftSource, refs: string[]): Promise<string[]> {
    const columns = new Set<string>();
    for (const [key, schema] of this.sourceSchemas.entries())
      if (key.startsWith(`${source.id}:`)) for (const column of schema) columns.add(column.name);
    const ids: string[] = [];
    for (const ref of refs.slice(0, 3)) {
      let found = this.documentIdsByReference.get(ref);
      if (!found) {
        found = [];
        const reference = this.references.get(ref);
        if (reference?.row._id) found = [reference.row._id];
        else if (reference) {
          const query = documentIdQuery(
            source.esql,
            reference.query,
            reference.row,
            columns,
            reference.emitter
          );
          if (query)
            try {
              const response = await this.clients.streamDataEsClient.esql.query(
                { query },
                { signal: this.signal, requestTimeout: 10000 }
              );
              if (response.is_partial)
                throw new Error(
                  'Telemetry query returned partial results. Narrow the scope and retry.'
                );
              found = response.values
                .map((values) => (values[0] === null ? '' : String(values[0])))
                .filter(Boolean);
            } catch {
              found = [];
            }
        }
        this.documentIdsByReference.set(ref, found);
      }
      for (const id of found) if (!ids.includes(id)) ids.push(id);
      if (ids.length >= 3) break;
    }
    return ids.slice(0, 3);
  }

  /** Emitting service/namespace grouped by populated values of the selected fields. */
  private async groupedFieldInventory(
    source: NightshiftSource,
    columns: string[],
    fields: string[],
    args: z.infer<typeof sourceQuerySchema>,
    guidance: { noFields: string; found: string; empty: string; collectPeers?: boolean }
  ): Promise<object> {
    if (!fields.length)
      return { sourceId: source.id, fields: [], records: [], nextAction: guidance.noFields };
    const identity = [
      ...SERVICE_NAME_COLUMNS,
      'resource.attributes.service.namespace',
      'service.namespace',
      'namespace',
    ].filter((name) => columns.includes(name));
    const scope = buildServiceScopeFilter(columns, args.serviceNames, args.serviceNamespace);
    const query = `FROM ${source.view_name} | ${sourceTimeWindow(
      args.lookbackMinutes,
      args.endOffsetMinutes
    )} | ${scope}WHERE ${fields
      .map((name) => `${field(name)} IS NOT NULL`)
      .join(' OR ')} | STATS count=COUNT(*) BY ${[...identity, ...fields]
      .map(field)
      .join(', ')} | LIMIT 501`;
    const response = await this.clients.streamDataEsClient.esql.query(
      { query },
      { signal: this.signal, requestTimeout: 30000 }
    );
    if (response.is_partial)
      throw new Error('Telemetry query returned partial results. Narrow the scope and retry.');
    const rows = response.values.map((values) =>
      Object.fromEntries(
        response.columns
          .map((column, index): [string, string] => [
            column.name,
            values[index] === null ? '' : String(values[index]),
          ])
          .filter(([, value]) => value !== '')
      )
    );
    const rowRefs = this.record(source.id, rows, query);
    const reported = this.reportedLanguages.get(source.id) ?? new Map<string, string>();
    for (const [service, language] of languagesFromRows(rows))
      if (!reported.has(service)) reported.set(service, language);
    this.reportedLanguages.set(source.id, reported);
    if (guidance.collectPeers) {
      const emitters = (this.observations.get(source.id) ?? []).map(rowIdentity);
      for (const [i, row] of rows.slice(args.offset, args.offset + args.maxRows).entries()) {
        for (const peer of directedPeers(row, emitters, source.id, rowRefs[args.offset + i])) {
          this.observedPeerLinks.set(
            JSON.stringify([
              source.id,
              peer.source,
              peer.sourceNamespace,
              peer.target,
              peer.targetNamespace,
            ]),
            peer
          );
        }
      }
    }
    const nextOffset = args.offset + args.maxRows;
    return {
      sourceId: source.id,
      fields: fields.filter((name) => rows.some((row) => row[name])),
      query,
      totalGroups: rows.length,
      records: rows.slice(args.offset, nextOffset).map((row, index) => ({
        ...row,
        observedService: rowIdentity(row),
        evidenceRef: rowRefs[args.offset + index],
      })),
      hasMore: nextOffset < rows.length,
      nextOffset: nextOffset < rows.length ? nextOffset : null,
      truncated: rows.length > 500,
      nextAction: rows.length ? guidance.found : guidance.empty,
    };
  }

  private checkpoint(key: string, value: object): boolean {
    const hash = signature(value);
    this.pendingCheckpoints[key] = { signature: hash, checkedAt: new Date().toISOString() };
    return this.checkpoints[key]?.signature !== hash;
  }

  async execute(name: string, parameters: object): Promise<ToolResponseStructured> {
    if (name === 'esql_guide') return readEsqlGuide(parameters);
    if (name === 'detection_sources') {
      const args = detectionSourcesSchema.parse(parameters);
      const sources = this.sources.filter((source) => source.enabled);
      const nextOffset = args.offset + args.limit;
      const hasMore = nextOffset < sources.length;
      return {
        snapshotAt: this.sourcesSnapshotAt,
        offset: args.offset,
        limit: args.limit,
        total: sources.length,
        hasMore,
        nextOffset: hasMore ? nextOffset : null,
        sources: sources.slice(args.offset, nextOffset).map((source) => ({
          id: source.id,
          slug: source.slug,
          title: source.title,
          description: source.description ?? null,
          tags: source.tags,
          type: source.type,
          viewName: source.view_name,
          revision: source.esql_updated_at,
          lastNoveltyCheckAt: this.checkpoints[`${source.id}:novelty`]?.checkedAt ?? null,
        })),
        prioritySourceId: this.run.sourceId ?? null,
      };
    }
    if (name === 'source_esql') {
      const suppliedWindow = z
        .object({ lookbackMinutes: z.number().optional(), lookbackHours: z.number().optional() })
        .parse(parameters);
      const args = sourceQuerySchema.parse({
        ...parameters,
        lookbackMinutes:
          suppliedWindow.lookbackMinutes ??
          (suppliedWindow.lookbackHours === undefined
            ? undefined
            : suppliedWindow.lookbackHours * 60),
      });
      args.sourceIds = [
        ...new Set(
          args.sourceIds.map((selector) => {
            if (this.sources.some((source) => source.id === selector)) return selector;
            const matches = this.sources.filter(
              (source) => source.enabled && source.slug === selector
            );
            return matches.length === 1 ? matches[0].id : selector;
          })
        ),
      ];
      const requestedTemplate = args.template;
      // An explicit pipeline is authoritative; never silently replace a requested latest-row read with category samples.
      if (args.template === 'samples' && args.pipeline?.trim()) args.template = 'custom';
      const boundedRead = ['custom', 'samples', 'relationships'].includes(args.template);
      if (args.sampleProbability !== undefined && !boundedRead)
        throw new Error(
          'sampleProbability requires custom, samples or relationships. Remove it or select a supported template.'
        );
      if (boundedRead && args.offset > 0)
        throw new Error(
          'This live result cannot resume by offset. Narrow the time, service or operation and query from offset zero.'
        );
      const comparisonOffset = args.compareEndOffsetMinutes;
      const hasComparisonScope =
        args.serviceNames?.length ||
        args.serviceNamespace ||
        (args.template === 'custom' && /^\s*\|?\s*WHERE\s+/i.test(args.pipeline ?? ''));
      if (
        comparisonOffset !== undefined &&
        (args.sourceIds.length !== 1 ||
          !['custom', 'samples'].includes(args.template) ||
          !hasComparisonScope ||
          comparisonOffset < args.endOffsetMinutes + args.lookbackMinutes)
      ) {
        throw new Error(
          'For paired windows select one source. Use samples with serviceNames/serviceNamespace, or custom with a leading WHERE filter or service scope. Set compareEndOffsetMinutes before the entire current window.'
        );
      }
      const results = [];
      const firstLook: Record<string, object> = {};
      for (const id of args.sourceIds) {
        if (!this.sources.some((item) => item.id === id && item.enabled)) {
          results.push({
            sourceId: id,
            requestedTemplate,
            executedTemplate: null,
            status: 'failed',
            error: `Unknown or disabled sourceId. Enabled source IDs: ${this.sources
              .filter((item) => item.enabled)
              .map((item) => item.id)
              .join(', ')}. Copy the ID or use the exact short slug from detection_sources.`,
            coverageComplete: false,
          });
          continue;
        }
        let executedTemplate = args.template;
        try {
          if (!['volume', 'schema'].includes(args.template) && !this.volumeProbedSources.has(id)) {
            executedTemplate = 'volume';
            const probe = await this.querySource(this.source(id), {
              ...args,
              template: 'volume',
              lookbackMinutes: 1,
              endOffsetMinutes: 0,
            });
            this.volumeProbedSources.add(id);
            results.push({
              ...probe,
              requiresPlanning: true,
              requestedTemplate,
              executedTemplate,
              status: 'requires_planning',
              nextAction:
                'The requested data query was not executed. Inspect this bounded volume/latency probe, then choose service/namespace/time scope and an exploratory sampleProbability where useful. Resubmit an appropriately scoped query; use unsampled small windows to confirm incident rates/recovery.',
            });
            continue;
          }
          const requestedAt = Date.now();
          const result = await this.querySource(this.source(id), args);
          if (args.template === 'volume') this.volumeProbedSources.add(id);
          results.push({
            ...result,
            evidenceWindow: {
              kind: args.endOffsetMinutes > 0 ? 'historical_comparison' : 'current',
              requestedAt: new Date(requestedAt).toISOString(),
              lookbackMinutes:
                'lookbackMinutes' in result && typeof result.lookbackMinutes === 'number'
                  ? result.lookbackMinutes
                  : args.lookbackMinutes,
              endOffsetMinutes: args.endOffsetMinutes,
            },
            requestedTemplate,
            executedTemplate,
            status: 'unavailable' in result ? 'unavailable' : 'completed',
          });
          if (args.template === 'inventory' && !this.firstLookSources.has(id)) {
            this.firstLookSources.add(id);
            firstLook[id] = await this.firstLook(this.source(id), args);
          }
          if (!this.emissionInventories.has(id) && !['volume', 'schema'].includes(args.template)) {
            try {
              firstLook[id] = {
                ...firstLook[id],
                services: await this.serviceInventory(this.source(id), {
                  ...args,
                  lookbackMinutes: Math.min(args.lookbackMinutes, 3),
                  endOffsetMinutes: 0,
                }),
              };
            } catch (error) {
              firstLook[id] = {
                services: { error: error instanceof Error ? error.message : String(error) },
              };
            }
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (executedTemplate === 'volume' && /Unknown column \[@timestamp\]/i.test(message)) {
            results.push({
              sourceId: id,
              requestedTemplate,
              executedTemplate,
              status: 'unavailable',
              coverageComplete: false,
              nextAction:
                'This source view currently exposes no @timestamp column for a bounded volume probe. Record unavailable coverage and continue with emitting sources. Recheck schema in a later run.',
            });
            continue;
          }
          const unavailable = /Unknown index|not enabled|not found|unavailable/i.test(message);
          const timedOut = /timeout|timed out/i.test(message);
          if (
            !timedOut &&
            (args.template === 'novelty' || args.template === 'schema' || unavailable)
          ) {
            this.unhealthy.add(id);
            this.failures.set(id, unavailable ? 2 : (this.failures.get(id) ?? 0) + 1);
          }
          results.push({
            sourceId: id,
            requestedTemplate,
            executedTemplate,
            status: 'failed',
            error: message,
            lookbackMinutes: args.lookbackMinutes,
            endOffsetMinutes: args.endOffsetMinutes,
            nextAction: timedOut
              ? 'Reduce the time interval or scope services/fields; try a short volume probe and separate older intervals. Do not repeat the same broad scan or treat timeout as absent data.'
              : /verification_exception|parsing_exception|Unknown column/i.test(message)
              ? 'Repair the query before retrying. For unknown columns, call source_esql template=schema in this source with fieldSearch and pagination, then profile the observed fields; JSON message keys are not mapped columns. JSON_EXTRACT returns a keyword: compare an extracted flag to "true" or "false", or convert it with TO_BOOLEAN before a boolean comparison. Define computed aliases before use and retain needed columns across STATS/KEEP boundaries. For parsing errors call esql_guide topic=errors; use first_seen/last_seen instead of unquoted first/last. Quote literal dotted names, leave wildcard patterns unquoted. Keep the same bounded scope. Failed queries provide no incident or recovery evidence.'
              : undefined,
            coverageComplete: false,
          });
        }
      }
      const targets = this.sources.filter(
        (source) => source.enabled && (!this.run.sourceId || source.id === this.run.sourceId)
      );
      this.blocked =
        targets.length > 0 && targets.every((source) => (this.failures.get(source.id) ?? 0) >= 2);
      if (JSON.stringify({ results }).length > 24000) {
        return {
          ...(comparisonOffset === undefined ? {} : { comparisonDeferred: true }),
          results: results.map((result) => {
            if (!('changed' in result)) {
              const details = result as Record<string, unknown>;
              return {
                requestedTemplate: result.requestedTemplate,
                executedTemplate: result.executedTemplate,
                status: result.status,
                sampling: details.sampling,
                sourceId: details.sourceId,
                error: details.error,
                totalGroups: details.totalGroups,
                totalColumns: details.totalColumns,
                coverageComplete: details.coverageComplete,
                truncated: details.truncated,
                requiresPlanning: details.requiresPlanning,
                needsDetails: true,
                hasMore: !boundedRead,
                nextOffset: boundedRead ? null : args.offset,
              };
            }
            const summary = result as unknown as {
              sourceId: string;
              changed: boolean;
              serviceGroups: number;
              entityGapCount: number;
              patternGroups: number;
              coverageComplete: boolean;
            };
            return {
              requestedTemplate: result.requestedTemplate,
              executedTemplate: result.executedTemplate,
              status: result.status,
              sourceId: summary.sourceId,
              changed: summary.changed,
              serviceGroups: summary.serviceGroups,
              entityGapCount: summary.entityGapCount,
              patternGroups: summary.patternGroups,
              coverageComplete: summary.coverageComplete,
              needsDetails: summary.changed || summary.entityGapCount > 0,
            };
          }),
          nextAction:
            'Batch summary only: request details one source at a time with maxRows=5 and narrow live queries by service or time; use fieldSearch for infrastructure/schema subsets. No evidence has been discarded from the server.',
          ...(Object.keys(firstLook).length ? { firstLook } : {}),
          failed: results.some((result) => 'error' in result),
        };
      }
      const comparison =
        comparisonOffset !== undefined && results[0]?.status === 'completed'
          ? await this.execute('source_esql', {
              ...args,
              compareEndOffsetMinutes: undefined,
              endOffsetMinutes: comparisonOffset,
            })
          : undefined;
      return {
        results,
        ...(comparison
          ? {
              baselineComparison: comparison.results,
              comparisonGuidance:
                'This comparison window can already contain the incident. When fresh customer requests repeatedly terminate in server failures in both windows, report the active symptom now. Use earlier ordinary traffic to locate onset. For diagnostics, retries or expected rejections, verify a breached operation before reporting.',
            }
          : {}),
        ...(requestedTemplate !== args.template
          ? {
              templateRequested: requestedTemplate,
              templateUsed: args.template,
              adjustment:
                'Executed the explicit pipeline as custom instead of silently ignoring it for representative category sampling.',
            }
          : {}),
        ...(Object.keys(firstLook).length
          ? {
              firstLook,
              firstLookNote:
                'Automatic bounded emitting-service inventory on the first data read of each source; the inventory template additionally inspects technologies/peers. Check current operation outcomes across the emitting namespaces before starting rule maintenance for an old event. services lists observed emitting services in the selected bounded window, rarest first, with row refs (save a service entity for each, including rare emitters); technology and peer groupings cover the same window as the inventory. Use them to save technology KIs (language, runtime, frameworks from scope.name and service.framework.*), service languages and dependencies; page or rerun template=technology|peers for other strata.',
            }
          : {}),
        failed: results.some((result) => 'error' in result),
      };
    }
    if (name === 'knowledge_indicators') {
      const args = knowledgeSchema.parse(parameters);
      if (args.featuresJson?.trim()) {
        let payload: Array<Record<string, unknown>>;
        try {
          payload = z
            .array(z.record(z.string().max(100), z.json()))
            .max(100)
            .parse(JSON.parse(args.featuresJson));
        } catch {
          throw new Error(
            'featuresJson must be a JSON array of at most 100 objects. Put feature KIs here and measurements in queries.'
          );
        }
        const features: NonNullable<z.infer<typeof knowledgeSchema>['features']> = [];
        const queries: Array<z.infer<typeof queryKiInputSchema>> = [];
        const rejected: Array<{ id: string; reason: string }> = [];
        for (const [index, record] of payload.entries()) {
          const isQuery =
            record.esql &&
            typeof record.esql === 'object' &&
            !Array.isArray(record.esql) &&
            'query' in record.esql;
          const parsed = isQuery
            ? queryKiInputSchema.safeParse(record)
            : knowledgeSchema.shape.features.unwrap().element.safeParse({
                tags: [],
                evidence: [],
                evidence_doc_ids: [],
                ...record,
              });
          if (!parsed.success) {
            rejected.push({
              id: String(record.id ?? `record-${index + 1}`),
              reason: parsed.error.issues
                .slice(0, 4)
                .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
                .join('; '),
            });
          } else if ('esql' in parsed.data) queries.push(parsed.data);
          else features.push(parsed.data);
        }
        if (queries.length && args.queriesJson?.trim())
          throw new Error(
            'Put query KIs in one place: prefer queries separately from featuresJson.'
          );
        const batches: ToolResponseStructured[] = [];
        for (let index = 0; index < features.length; index += 25)
          batches.push(
            await this.knowledge({
              ...args,
              featuresJson: undefined,
              features: features.slice(index, index + 25),
              queries: undefined,
              queriesJson: undefined,
            })
          );
        const measurements = [...(args.queries ?? []), ...queries];
        for (const query of measurements) {
          try {
            batches.push(
              await this.knowledge({
                ...args,
                featuresJson: undefined,
                features: undefined,
                queries: [query],
                queriesJson: undefined,
              })
            );
          } catch (error) {
            rejected.push({
              id: query.id,
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (args.queriesJson?.trim())
          batches.push(
            await this.knowledge({
              ...args,
              featuresJson: undefined,
              features: undefined,
              queries: undefined,
            })
          );
        const collect = (key: string) =>
          batches.flatMap((batch) => (Array.isArray(batch[key]) ? batch[key] : []));
        return {
          sourceId: args.sourceId,
          saved: collect('saved'),
          savedQueries: collect('savedQueries'),
          unchanged: collect('unchanged'),
          rejected: [...collect('rejected'), ...rejected],
          warnings: collect('warnings'),
          followUp: batches.map((batch) => batch.followUp).find(Boolean),
          ...(rejected.length
            ? {
                nextAction:
                  'Valid records are saved. Correct only rejected IDs; do not resend successful records. Measurements use queries, not feature objects.',
              }
            : {}),
        };
      }
      return this.knowledge(args);
    }
    if (name === 'kibana_information') {
      const args = kibanaSchema.parse(parameters);
      const registry = await this.server.agentBuilder?.tools.getRegistry({ request: this.request });
      if (!registry)
        return { status: 'unavailable', error: 'Agent Builder tool registry is unavailable.' };
      const tools = await registry.list();
      const allowed = tools.filter(
        (tool) =>
          tool.annotations?.readOnlyHint === true &&
          /observability|apm|slo|alert|rule|infra|dashboard|service|anomaly|machine.learning|\bml\b/i.test(
            `${tool.id} ${tool.description}`
          )
      );
      if (args.action === 'catalog') {
        const terms =
          args.query
            ?.toLowerCase()
            .split(/[\s|,]+/)
            .filter(Boolean) ?? [];
        const matches = allowed
          .filter(
            (tool) =>
              !terms.length ||
              terms.some((term) => (tool.id + ' ' + tool.description).toLowerCase().includes(term))
          )
          .sort((a, b) => a.id.localeCompare(b.id));
        const next = args.offset + args.limit;
        return {
          status: 'completed',
          total: matches.length,
          offset: args.offset,
          limit: args.limit,
          hasMore: next < matches.length,
          nextOffset: next < matches.length ? next : null,
          tools: matches
            .slice(args.offset, next)
            .map((tool) => ({ id: tool.id, description: tool.description.slice(0, 180) })),
        };
      }
      const tool = allowed.find((item) => item.id === args.toolId);
      if (!tool)
        return {
          error:
            'describe/execute requires a nonempty toolId from catalog; no Kibana lookup was executed.',
          nextAction:
            'Use action=catalog with a relevant query, then describe the returned tool before execute. Source-only evidence does not require an unrelated Kibana lookup.',
          availableTools: allowed
            .slice(0, 8)
            .map((tool) => ({ id: tool.id, description: tool.description.slice(0, 100) })),
        };
      const toolSchema = await tool.getSchema();
      if (args.action === 'describe')
        return { id: tool.id, description: tool.description, schema: z.toJSONSchema(toolSchema) };
      if (args.parameters !== undefined && args.parametersJson !== undefined)
        return { error: 'Supply either parameters or parametersJson. Remove the other field.' };
      let toolParameters = args.parameters ?? {};
      if (args.parametersJson !== undefined) {
        try {
          toolParameters = z
            .record(z.string().max(100), z.json())
            .parse(JSON.parse(args.parametersJson));
        } catch {
          return {
            error: 'parametersJson must be a JSON object matching the described tool schema',
            schema: z.toJSONSchema(toolSchema),
          };
        }
      }
      const validatedParameters = toolSchema.safeParse(toolParameters);
      if (!validatedParameters.success)
        return {
          error: 'Correct the fields listed in issues and retry with parameters or parametersJson.',
          issues: validatedParameters.error.issues,
          schema: z.toJSONSchema(toolSchema),
        };
      const result = await this.server.agentBuilder?.tools.execute({
        toolId: tool.id,
        toolParams: validatedParameters.data,
        request: this.request,
      });
      if (!result) throw new Error('Kibana information tools are unavailable');
      const provenance = {
        toolId: tool.id,
        parameters: validatedParameters.data,
        collectedAt: new Date().toISOString(),
      };
      if (!result.results)
        return {
          provenance,
          status: 'incomplete',
          error:
            'The Kibana tool returned without a result. Inspect its required interaction before retrying.',
        };
      const failures = result.results.filter((item) => item.type === 'error');
      const failed = failures.length > 0;
      const changed =
        !failed && args.checkpointKey
          ? this.checkpoint(
              'kibana:' +
                signature([args.checkpointKey, tool.id, stableStringify(validatedParameters.data)]),
              JSON.parse(
                stableStringify(result.results, {
                  replacer: (key, value) => (key === 'tool_result_id' ? undefined : value),
                })
              )
            )
          : undefined;
      const items = [];
      let size = 0;
      for (const item of result.results) {
        size += JSON.stringify(item).length + 1;
        if (size > 12000) break;
        items.push(item);
      }
      const truncated = items.length < result.results.length;
      return {
        provenance,
        changed,
        results: items,
        totalResults: result.results.length,
        truncated,
        status: failed
          ? failures.length === result.results.length
            ? 'failed'
            : 'partial'
          : 'completed',
        ...(failed
          ? {
              failed: true,
              error: failures
                .map((item) =>
                  'message' in item.data
                    ? String(item.data.message)
                    : 'Kibana tool reported an error'
                )
                .join(' | ')
                .slice(0, 1000),
            }
          : {}),
        ...(truncated
          ? {
              nextAction:
                'Narrow the lookup scope or request fewer fields to retrieve complete result items.',
            }
          : {}),
        monitoringAssessed:
          !failed &&
          !truncated &&
          items.length > 0 &&
          /^observability\.(?:get|list|search)_(?:alerts|rules|slos|slo_details)$/.test(tool.id),
      };
    }
    if (name === 'finish_exploration') {
      const parsed = finishSchema.parse(parameters);
      const args = {
        ...parsed,
        remainingGaps: mergeUnexploredDimensions(parsed.remainingGaps, parsed.dimensionReview),
      };
      const coverageComplete = args.coverageComplete && args.remainingGaps.length === 0;
      const outcome = coverageComplete ? args.outcome : 'partial';
      const targetIds = this.run.sourceId
        ? [this.run.sourceId]
        : this.sources.filter((source) => source.enabled).map((source) => source.id);
      if (
        outcome !== 'partial' &&
        targetIds.some((id) => this.unhealthy.has(id) || !this.examined.has(id))
      )
        throw new Error(
          'Coverage is incomplete: finish as partial or inspect every target source successfully'
        );
      if (outcome === 'nothing_new' && this.run.written > 0)
        throw new Error('Knowledge was written; finish as learned');
      this.run.outcome = outcome;
      this.run.coverageComplete = coverageComplete && outcome !== 'partial';
      this.run.remainingGaps = args.remainingGaps;
      this.run.summary = args.summary;
      this.finished = true;
      return {
        finished: true,
        outcome,
        coverageComplete: this.run.coverageComplete,
        remainingGaps: args.remainingGaps,
        written: this.run.written,
      };
    }
    throw new Error(`Unknown exploration tool: ${name}`);
  }

  private async querySource(
    source: NightshiftSource,
    args: z.infer<typeof sourceQuerySchema>
  ): Promise<object> {
    const now = Date.now();
    const lookbackMinutes = args.lookbackMinutes;
    const endOffsetMinutes = args.endOffsetMinutes;
    if (args.template === 'volume') {
      const probe = (minutes: number) =>
        this.clients.streamDataEsClient.esql.query(
          { query: volumeQuery(source.view_name, minutes, endOffsetMinutes) },
          { signal: this.signal, requestTimeout: 30000 }
        );
      const started = Date.now();
      let minutes = lookbackMinutes;
      let response = await probe(minutes);
      if (response.is_partial && minutes > 1) {
        this.signal.throwIfAborted();
        minutes = 1;
        response = await probe(minutes);
      }
      if (response.is_partial)
        throw new Error(
          'Volume probe returned partial results even at one minute. Throughput is unknown; inspect source availability and continue on independent sources.'
        );
      const count = Number(response.values[0]?.[0]);
      if (!Number.isFinite(count) || count < 0)
        throw new Error(
          'Volume probe did not return a valid count; do not assume this source is empty.'
        );
      const volume = summarizeVolume(count, minutes, Date.now() - started);
      let recentWindow;
      if (
        source.type === 'logs' &&
        !endOffsetMinutes &&
        minutes > 3 &&
        volume.countRelation === 'gte' &&
        volume.elapsedMs < 1000
      ) {
        // A capped hourly count cannot tell us whether the three-minute outcome census is cheap.
        const recentStarted = Date.now();
        try {
          const recent = await probe(3);
          const documents = recent.values[0]?.[0];
          if (!recent.is_partial && typeof documents === 'number' && documents >= 0)
            recentWindow = summarizeVolume(documents, 3, Date.now() - recentStarted);
        } catch {
          this.signal.throwIfAborted(); // The original volume observation is still valid.
        }
      }
      if (!endOffsetMinutes) {
        const planning = recentWindow ?? volume;
        const boundedMinutes =
          planning.countRelation === 'eq' &&
          planning.elapsedMs < 1000 &&
          planning.documentsPerSecond > 0
            ? Math.min(
                recentWindow ? 3 : 10,
                Math.floor(10000 / (60 * planning.documentsPerSecond))
              )
            : 0;
        this.exceptionWindowMinutes.set(source.id, boundedMinutes);
      }
      return {
        sourceId: source.id,
        query: volumeQuery(source.view_name, minutes, endOffsetMinutes),
        ...(recentWindow && { recentWindow: { lookbackMinutes: 3, ...recentWindow } }),
        lookbackMinutes: minutes,
        ...(minutes !== lookbackMinutes
          ? {
              requestedLookbackMinutes: lookbackMinutes,
              retryReason: 'The original volume probe was partial.',
            }
          : {}),
        endOffsetMinutes,
        ...volume,
      };
    }
    const inventoryKey = `${source.id}:${lookbackMinutes}:${endOffsetMinutes}`;
    const schema =
      this.sourceSchemas.get(inventoryKey) ??
      (await getEsqlColumnSchema({
        esClient: this.clients.streamDataEsClient,
        index: source.view_name,
        start: now - (lookbackMinutes + endOffsetMinutes) * 60000,
        end: now - endOffsetMinutes * 60000,
        signal: this.signal,
      }));
    this.sourceSchemas.set(inventoryKey, schema);
    if (!schema.length) {
      this.examined.add(source.id);
      this.unhealthy.delete(source.id);
      return {
        sourceId: source.id,
        empty: true,
        coverageComplete: false,
        note: 'No schema/data returned in this interval. Check older intervals or widen a cheap probe; this does not establish source-wide absence.',
      };
    }
    if (args.template === 'schema') {
      const keywords = args.fieldSearch?.toLowerCase().split('|').filter(Boolean) ?? [];
      const matching = schema.filter(
        (column) =>
          !keywords.length ||
          keywords.some((keyword) => column.name.toLowerCase().includes(keyword))
      );
      const { page, ...paging } = pageSourceFields(matching, args.offset, args.maxRows);
      const refs = this.record(
        source.id,
        page.map((column) => ({ schema_field: column.name, schema_type: column.type })),
        `Source view schema over ${lookbackMinutes} minutes ending ${endOffsetMinutes} minutes ago`
      );
      return {
        sourceId: source.id,
        identityColumns: sourceIdentityColumns(schema.map((column) => column.name)),
        columns: page.map((column, index) => ({ ...column, evidenceRef: refs[index] })),
        totalColumns: matching.length,
        ...paging,
        pagingNote: paging.offsetReset
          ? 'Requested offset exceeded the current filtered fields; returned the first matching page. Reset offset to zero when changing fieldSearch.'
          : undefined,
        metadataIdAvailable: matching.some((column) => column.name === '_id'),
      };
    }
    const columns = schema.map((column) => column.name).sort();
    if (!columns.includes('@timestamp'))
      throw new Error(
        'Source lacks @timestamp; refusing an unbounded historical scan. Inspect schema/context instead.'
      );
    if (args.template === 'profile') {
      const keywords = (args.fieldSearch ?? '')
        .toLowerCase()
        .split('|')
        .map((word) => word.trim())
        .filter(Boolean);
      const matching = columns.filter(
        (name) => !keywords.length || keywords.some((word) => name.toLowerCase().includes(word))
      );
      const { page: fields, ...paging } = pageSourceFields(
        matching,
        args.offset,
        Math.min(args.maxRows, 12)
      );
      if (!fields.length)
        return { sourceId: source.id, fields: [], totalFields: matching.length, hasMore: false };
      const scope = buildServiceScopeFilter(columns, args.serviceNames, args.serviceNamespace);
      const query = `FROM ${source.view_name} | ${sourceTimeWindow(
        lookbackMinutes,
        endOffsetMinutes
      )} | ${scope}STATS documents=COUNT(*), ${fields
        .map((name, index) => `non_null_${index}=COUNT(*) WHERE ${field(name)} IS NOT NULL`)
        .join(', ')}`;
      const response = await this.clients.streamDataEsClient.esql.query(
        { query },
        { signal: this.signal, requestTimeout: 30000 }
      );
      if (response.is_partial)
        throw new Error('Profile is partial; narrow the window/scope before interpreting counts');
      const values = Object.fromEntries(
        response.columns.map((column, index) => [column.name, response.values[0]?.[index]])
      );
      const rows = fields.map((name, index) => ({
        field: name,
        nonNullCount: values[`non_null_${index}`],
      }));
      const rowRefs = this.record(
        source.id,
        rows.map((row) => ({ field: row.field, nonNullCount: String(row.nonNullCount) })),
        query
      );
      return {
        sourceId: source.id,
        query,
        documents: values.documents,
        identityColumns: sourceIdentityColumns(columns),
        identityNote:
          'Use these actual emitting-service columns in KEEP. attributes.service.name is not a replacement for service.name/resource.attributes.service.name; a null arbitrary attribute does not mean absent emitter identity.',
        rows,
        rowRefs,
        totalFields: matching.length,
        ...paging,
        nextAction:
          'For populated fields, use WHERE field IS NOT NULL before KEEP/LIMIT, preserve the actual emitter/namespace and inspect units/type. Zero counts apply only to this interval and scope; rotate time/service before concluding absence.',
      };
    }
    if (args.template === 'infrastructure') {
      const inventory = await this.infrastructureInventory(
        source,
        columns,
        args.fieldSearch,
        lookbackMinutes,
        endOffsetMinutes,
        args.serviceNames,
        args.serviceNamespace
      );
      const nextOffset = args.offset + args.maxRows;
      const hostShare = new Map<string, Set<string>>();
      for (const row of inventory.rows) {
        const host = String(
          row['resource.attributes.host.name'] || row['host.name'] || row['host.hostname'] || ''
        ).toLowerCase();
        const container =
          row['attributes.container_id'] ||
          row.container_id ||
          row['container.id'] ||
          row['resource.attributes.container.id'];
        if (host && container)
          hostShare.set(host, (hostShare.get(host) ?? new Set()).add(container));
      }
      return {
        sourceId: source.id,
        fields: inventory.fields.filter((name) => inventory.rows.some((row) => row[name])),
        query: inventory.query,
        totalGroups: inventory.rows.length,
        records: inventory.rows.slice(args.offset, nextOffset).map((row, index) => {
          const containerId =
            row['attributes.container_id'] ||
            row.container_id ||
            row['container.id'] ||
            row['resource.attributes.container.id'];
          const services = containerId ? this.containerServices(containerId) : [];
          const hostField = ['resource.attributes.host.name', 'host.name', 'host.hostname'].find(
            (name) => row[name]
          );
          const hostValue = hostField ? String(row[hostField]).toLowerCase() : '';
          const orchestrated = Object.keys(row).some(
            (name) => row[name] && /(^|\.)(k8s|kubernetes)\./.test(name)
          );
          const hostNotContainer =
            Boolean(containerId && hostValue) &&
            !orchestrated &&
            !String(containerId).toLowerCase().startsWith(hostValue);
          return {
            ...compactResourceRow(row),
            observedService: rowIdentity(row),
            evidenceRef: inventory.rowRefs[args.offset + index],
            ...(hostNotContainer
              ? {
                  hostNotContainer: {
                    field: hostField,
                    value: row[hostField!],
                    sharedByContainers: hostShare.get(hostValue)?.size ?? 1,
                    guidance:
                      'This host value is not this container (container hostnames equal their ID prefix). It was attached by the shipping pipeline; do not record it as this service placement.',
                  },
                }
              : {}),
            ...(services.length > 1
              ? {
                  attributionWarning:
                    'Container ID is attributed to multiple service identities; record the resource without asserting service ownership.',
                  observedServiceIdentities: services,
                }
              : {}),
          };
        }),
        hasMore: nextOffset < inventory.rows.length,
        nextOffset: nextOffset < inventory.rows.length ? nextOffset : null,
        truncated: inventory.truncated,
        coverageComplete: !inventory.truncated,
        nextAction: inventory.rows.length
          ? 'Persist observed resources with evidence_refs and stable IDs. If attributionWarning is present, omit service_name/service_namespace; the resource still exists. If hostNotContainer is present, keep that host value off the container/service KI. Host fields may describe a collector, not an application host: do not claim application placement without supporting evidence. Page only when useful. Never infer Kubernetes from a container ID.'
          : 'No non-null infrastructure metadata in these fields. Check another fieldSearch subset or relevant read-only Kibana/APM tools; do not fabricate hosts or pods.',
      };
    }
    if (args.template === 'technology' || args.template === 'peers') {
      const technology = args.template === 'technology';
      return this.groupedFieldInventory(
        source,
        columns,
        columns.filter(technology ? technologyField : peerField),
        args,
        technology
          ? {
              noFields:
                'No SDK/runtime/language fields are mapped in this interval. Look for startup lines, stack traces or version banners with samples sampleKind=startup|errors before concluding technologies are unobservable.',
              found:
                'Save technology KIs per observed service with evidence_refs: programming_language from service.language.* or process.runtime.*, and from telemetry.sdk.language of an in-process SDK at moderate confidence when no runtime field exists; runtime and versions from process.runtime.*; frameworks and instrumentation libraries (subtype framework, one KI per distinct product with its services and version) from service.framework.*, scope.name/scope.version and telemetry.distro.*, e.g. ASP.NET Core, Entity Framework Core, Slim, connectrpc otelconnect, OpenTelemetry Java Instrumentation; skip application-internal scope names that are not products. Attribute each to its emitting service and namespace. Then refine each service entity KI with properties.language (and properties.runtime when observed) so the service itself carries its language. A collector or proxy that forwards telemetry is not evidence for another service.',
              empty:
                'No populated SDK/runtime/language values in this interval and scope. Rotate the time stratum or inspect startup/error samples before concluding technologies are unobservable.',
            }
          : {
              collectPeers: true,
              noFields:
                'No structured peer/destination/provider fields are mapped in this interval. Use trace_links, relationships and samples sampleKind=dependencies, and enumerate target keys inside message bodies.',
              found:
                'Each record is an emitting service with the populated peer-side fields its own logs name (peer.service, server.address, db.system, messaging.*, rpc.*, feature_flag.provider.name, url.domain...). A named outbound destination can support a directed dependency. A listening address, SDK provider or database engine alone does not identify a remote call. Resolve addresses to observed services and check direction. Save dependency KIs with evidence_refs, protocol and endpoint from the observed fields.',
              empty:
                'No populated peer/destination/provider values in this interval and scope. Rotate the time stratum, try trace_links, or inspect message bodies before concluding dependencies are unobservable.',
            }
      );
    }
    if (args.template === 'trace_links') {
      const query = traceLinksQuery(
        source.view_name,
        columns,
        sourceTimeWindow(lookbackMinutes, endOffsetMinutes),
        buildServiceScopeFilter(columns, args.serviceNames, args.serviceNamespace)
      );
      if (!query)
        return {
          sourceId: source.id,
          links: [],
          nextAction:
            'This source exposes no service name and trace ID columns together; use peers, relationships or samples instead.',
        };
      const response = await this.clients.streamDataEsClient.esql.query(
        { query },
        { signal: this.signal, requestTimeout: 30000 }
      );
      if (response.is_partial)
        throw new Error('Telemetry query returned partial results. Narrow the scope and retry.');
      const rows = response.values.map((values) =>
        Object.fromEntries(
          response.columns.map((column, index): [string, string] => [
            column.name,
            values[index] === null ? '' : String(values[index]),
          ])
        )
      );
      const rowRefs = this.record(source.id, rows, query);
      return {
        sourceId: source.id,
        query,
        links: rows.map((row, index) => ({ ...row, evidenceRef: rowRefs[index] })),
        nextAction: rows.length
          ? 'Each link is a set of services that log under the same trace IDs, with the number of traces. Co-occurrence is undirected and a trace can span services that never call each other. Pairs (size 2) are the strongest candidates. Confirm direction and the actual caller with samples or relationships from both services (for example a caller logging a call or outcome and the callee logging its handling), then save the dependency at moderate confidence with that basis. Do not save every pair of a larger set as edges.'
          : 'No trace shared by two to four services in this interval and scope. Rotate the time stratum or use peers and relationships.',
      };
    }
    const names = identityFields.filter((name) => columns.includes(name));
    // $. names refer to ES|QL views; quoting one changes it into a physical index name.
    const base = `FROM ${source.view_name}`;
    const time = columns.includes('@timestamp')
      ? ` | ${sourceTimeWindow(lookbackMinutes, endOffsetMinutes)}`
      : '';
    let pipeline = names.length
      ? `STATS count=COUNT(*) BY ${names.map(field).join(', ')} | LIMIT 501`
      : 'STATS count=COUNT(*)';
    const warnings: string[] = [];
    if (args.template === 'relationships' || args.template === 'samples') {
      const messageExpression = sourceLogExpression(columns);
      const serviceField = [
        'resource.attributes.service.name',
        'service.name',
        'service_name',
      ].find((name) => columns.includes(name));
      if (!messageExpression)
        return {
          sourceId: source.id,
          rows: [],
          rowRefs: [],
          unavailable:
            'This template requires log-message fields; use template=custom with KEEP of observed schema fields and LIMIT to read metrics or traces. This is not evidence that the source is empty.',
        };
      const grouping = serviceField ? [serviceField] : mappedWorkloadFields(columns);
      const namespaceField = [
        'resource.attributes.service.namespace',
        'service.namespace',
        'namespace',
      ].find((name) => columns.includes(name));
      const scopedFilter = buildServiceScopeFilter(
        columns,
        args.serviceNames,
        args.serviceNamespace
      );
      if (namespaceField) grouping.push(namespaceField);
      grouping.push(
        ...['attributes.fluent.tag', 'fluent.tag', 'data_stream.dataset'].filter((name) =>
          columns.includes(name)
        )
      );
      const expressions = {
        representative: '',
        outcomes: '',
        dependencies:
          'hops|upstream|downstream|dependenc|depends|https?://|grpc|rpc|connect|call to|calling|request|fetch|destination|target|publish|consum|queue|topic|broker|attempt|endpoint|peer|remote|database|cache|redis|postgres|mysql|mongo|kafka|rabbit|amqp|host=|port=|reconcil|sync',
        errors: 'error|fail|unavailable|timeout|exception|refused|fallback|retry',
        startup: 'start|listen|ready|version|runtime|initialized|boot',
      };
      const expression =
        args.template === 'relationships' ? expressions.dependencies : expressions[args.sampleKind];
      const observedTimes = columns.includes('@timestamp')
        ? ', first_seen=MIN(`@timestamp`), last_seen=MAX(`@timestamp`)'
        : '';
      // Keep distinct structured outcome names even when CATEGORIZE would merge similar log lines.
      const outcomes = args.template === 'samples' && args.sampleKind === 'outcomes';
      const classify = outcomes
        ? 'EVAL outcome_label=CASE(STARTS_WITH(TRIM(log), "{"), COALESCE(TO_STRING(JSON_EXTRACT(log, "message")), TO_STRING(JSON_EXTRACT(log, "event")))) | '
        : '';
      const recentCount =
        outcomes && columns.includes('@timestamp')
          ? `, newest_minute_count=COUNT(*) WHERE \`@timestamp\` >= NOW() - ${
              endOffsetMinutes + 1
            } minutes`
          : '';
      const pattern = outcomes ? 'CASE(outcome_label IS NULL, log, "structured event")' : 'log';
      pipeline = `${scopedFilter}EVAL log=${messageExpression} | ${classify}${
        expression ? `WHERE TO_LOWER(log) RLIKE ".*(${expression}).*" | ` : ''
      }STATS count=COUNT(*)${observedTimes}${recentCount}, sample=TOP(log, 1, "desc"), sample_low=TOP(log, 1, "asc"), sample_any=SAMPLE(log, 1) BY pattern=CATEGORIZE(${pattern})${
        outcomes ? ', outcome_label' : ''
      }${grouping.map((name) => `, ${field(name)}`).join('')} | SORT count DESC`;
    }
    if (args.template === 'custom') {
      if (!args.pipeline) throw new Error('Custom queries require an ES|QL pipeline');
      const commands = args.pipeline
        .replace(/"(?:""|[^"])*"|'(?:''|[^'])*'|`[^`]*`/g, '')
        .toUpperCase();
      if (/[;]|\/\*|\/\//.test(commands) || /\b(FROM|ROW|JOIN|LOOKUP|ENRICH|FORK)\b/.test(commands))
        throw new Error(
          'Provide a source-scoped pipeline without FROM, JOIN, LOOKUP, ENRICH, FORK, comments or semicolons'
        );
      let custom = args.pipeline.replace(/^\s*\|/, '').trim();
      // Only adapt a raw preview. A missing column in a predicate or aggregation changes its meaning.
      const preview = /^KEEP\s+([^|]+)\s*\|\s*((?:SORT\s+[^|]+\|\s*)?LIMIT\s+\d+)$/i.exec(custom);
      if (preview) {
        const names = preview[1].split(',').map((token) => token.trim());
        if (names.every((token) => /^(?:`[\w.@*-]+`|[\w.@*-]+)$/.test(token))) {
          const selections = new Set<string>();
          for (const token of names) {
            const name = token.replace(/^`|`$/g, '');
            if (columns.includes(name)) selections.add(field(name));
            else if (
              /^[\w.@-]+\.\*$/.test(name) &&
              columns.some((column) => column.startsWith(name.slice(0, -1)))
            ) {
              selections.add(name);
            } else if (name.includes('*')) selections.add(token);
            else
              warnings.push(
                `Unmapped preview column ${name} omitted. Inspect schema/profile to find the actual field.`
              );
          }
          if (!selections.size)
            throw new Error(
              `No requested preview columns are mapped. Inspect template=schema. Mapped fields include: ${columns
                .slice(0, 12)
                .join(', ')}`
            );
          custom = `KEEP ${[...selections].join(', ')} | ${preview[2]}`;
        }
      }
      pipeline =
        buildServiceScopeFilter(columns, args.serviceNames, args.serviceNamespace) + custom;
      const corrected = categorizeFirst(pipeline);
      if (corrected !== pipeline) {
        pipeline = corrected;
        warnings.push('Moved CATEGORIZE to the first STATS BY expression, as required by ES|QL.');
      }
      if (!columns.includes('_id') && /`?_id`?/.test(pipeline)) {
        pipeline = pipeline.replace(/\bKEEP\s+([^|]+)/gi, (statement, projection: string) => {
          const fields = projection.split(',').map((name: string) => name.trim());
          if (!fields.some((name: string) => name === '_id' || name === '`_id`')) return statement;
          warnings.push(
            'This view does not expose _id; omitted it from KEEP. Use rowRefs as evidence_refs, with evidence_doc_ids=[] instead.'
          );
          const retained = fields.filter((name: string) => name !== '_id' && name !== '`_id`');
          return `KEEP ${retained.length ? retained.join(', ') : '*'} `;
        });
      }
    }
    const offset = ['custom', 'relationships', 'samples'].includes(args.template) ? args.offset : 0;

    const limit =
      args.template === 'custom' || args.template === 'relationships' || args.template === 'samples'
        ? offset + args.maxRows + 1
        : 501;
    if (args.sampleProbability !== undefined && args.sampleProbability < 1) {
      if (!['custom', 'samples', 'relationships'].includes(args.template))
        throw new Error(
          'sampleProbability is for exploratory custom/samples/relationships queries. Use a bounded volume probe first.'
        );
      const scope = buildServiceScopeFilter(columns, args.serviceNames, args.serviceNamespace);
      pipeline =
        scope && pipeline.startsWith(scope)
          ? `${scope}SAMPLE ${args.sampleProbability} | ${pipeline.slice(scope.length)}`
          : `SAMPLE ${args.sampleProbability} | ${pipeline}`;
      warnings.push(
        `Exploratory probability sample (${args.sampleProbability}); counts and missing rows are not exact rates, completeness or recovery evidence.`
      );
    }
    let query = `${base}${time} | ${pipeline} | LIMIT ${limit}`;
    const executeQuery = (value: string) =>
      this.clients.streamDataEsClient.esql.query(
        { query: value, drop_null_columns: false },
        { signal: this.signal, requestTimeout: 30000 }
      );
    const response = await executeQuery(query).catch(async (error: Error) => {
      const suggestion = error.message.match(
        /Unknown column \[COUNT\], did you mean \[(COUNT\(\*?\))\]/i
      );
      if (args.template !== 'custom' || !suggestion) throw error;
      // Repair only the exact aggregate column verified by Elasticsearch, never guessed fields.
      const corrected = pipeline.replace(
        /(\bSORT\s+)([^|]+)/gi,
        (statement, prefix: string, sorting: string) => {
          const expressions = sorting.split(',').map((expression) => {
            const value = expression.trim();
            return /^COUNT(?:\s+(?:ASC|DESC))?$/i.test(value)
              ? value.replace(/^COUNT/i, field(suggestion[1]))
              : value;
          });
          return `${prefix}${expressions.join(', ')} `;
        }
      );
      if (corrected === pipeline) throw error;
      pipeline = corrected;
      query = `${base}${time} | ${pipeline} | LIMIT ${limit}`;
      warnings.push(
        `SORT COUNT referenced no column; retried once using the verified aggregate column ${suggestion[1]}. Alias aggregates explicitly, for example count=COUNT(*) and SORT count DESC.`
      );
      return executeQuery(query);
    });
    if (response.is_partial)
      throw new Error(
        'Telemetry query returned partial results. Narrow the window/scope before using counts as evidence.'
      );
    if (args.template === 'custom' && /\bLIKE\s+"(?:%[^"\n*?]*|[^"\n*?]+%)"/i.test(pipeline)) {
      warnings.push(
        'ES|QL LIKE matches percent signs literally. If you intended a prefix or substring, rerun with * (for example LIKE "*timeout*") before using these counts as evidence. Keep % when searching for a literal percentage.'
      );
    }
    if (
      args.template === 'custom' &&
      /JSON_EXTRACT\([^,]+,\s*"[^"\[\]]*\.[^"\[\]]*"\s*\)/i.test(pipeline) &&
      response.values.length > 0 &&
      response.columns.some((column, index) => response.values.every((row) => row[index] === null))
    ) {
      warnings.push(
        'A returned column is entirely null and this query uses dotted JSON paths. A literal dotted JSON key requires bracket notation, for example JSON_EXTRACT(message, "[\'error.message\']"); a dot path navigates nested objects. Inspect actual payloads before interpreting nulls as absent outcomes.'
      );
    }
    if (
      args.template === 'custom' &&
      sourceIdentityColumns(columns).length &&
      !response.columns.some((column) => sourceIdentityColumns(columns).includes(column.name))
    ) {
      warnings.push(
        `Output omits the mapped emitting-service identity fields (${sourceIdentityColumns(
          columns
        ).join(
          ', '
        )}). If attribution matters, include them in KEEP or grouping before concluding that identity is missing. A source-wide aggregate may intentionally omit identity.`
      );
    }
    const rows = response.values.map((values) =>
      Object.fromEntries(
        response.columns.map((column, index) => [
          column.name,
          values[index] === null ? '' : String(values[index]),
        ])
      )
    );
    if (
      args.template !== 'custom' &&
      args.template !== 'relationships' &&
      args.template !== 'samples'
    )
      rows.sort((left, right) =>
        JSON.stringify(
          Object.fromEntries(Object.entries(left).filter(([name]) => name !== 'count'))
        ).localeCompare(
          JSON.stringify(
            Object.fromEntries(Object.entries(right).filter(([name]) => name !== 'count'))
          )
        )
      );
    const rowRefs = this.record(
      source.id,
      rows,
      query,
      args.template === 'custom' ? response : undefined
    );
    const requestedServices = args.serviceNames ?? [];
    const returnedServices = new Set(
      rows.slice(offset, offset + args.maxRows).map((row) => rowIdentity(row).name)
    );
    const omittedServices = requestedServices.filter((name) => !returnedServices.has(name));
    if (requestedServices.length > 1 && omittedServices.length)
      warnings.push(
        `This page has no rows identifying requested services: ${omittedServices.join(
          ', '
        )}. Combined limited reads can be dominated by a hot emitter. Inspect those services separately or group by service; this page does not establish their current health or telemetry absence.`
      );
    if (
      source.type === 'metrics' &&
      response.columns.some((column) => column.type.startsWith('counter_'))
    )
      warnings.push(
        'These are cumulative counter values, not current rates. Keep populated series dimensions, instance/start/reset identity and sample timestamps when inspecting them; a numeric cast alone does not establish temporality.'
      );
    if (
      args.template === 'custom' ||
      args.template === 'relationships' ||
      args.template === 'samples'
    ) {
      const inlineSampling = (args.pipeline ?? '')
        .split('|')
        .map((command) => command.trim())
        .filter((command) => /^SAMPLE\s/i.test(command));
      const page = rows.slice(offset, offset + args.maxRows);
      const workloadColumns = mappedWorkloadFields(columns);
      const candidates = page.flatMap((row, index) =>
        dependencyCandidates(row, this.observedEntities()).map((candidate) => ({
          ...candidate,
          evidenceRef: rowRefs[offset + index],
          suggestedId: normalizeFeatureSlug(
            `dependency-${candidate.sourceNamespace}-${candidate.source}-${candidate.targetNamespace}-${candidate.target}`
          ),
          properties: {
            source: candidate.source,
            target: candidate.target,
            source_namespace: candidate.sourceNamespace,
            target_namespace: candidate.targetNamespace,
            ...(candidate.protocol ? { protocol: candidate.protocol } : {}),
          },
        }))
      );
      const uniqueCandidates = new Map<string, (typeof candidates)[number]>();
      for (const candidate of candidates) {
        const key = JSON.stringify([
          candidate.source,
          candidate.sourceNamespace,
          candidate.target,
          candidate.targetNamespace,
        ]);
        const prior = uniqueCandidates.get(key);
        if (!prior || (!prior.protocol && candidate.protocol)) uniqueCandidates.set(key, candidate);
      }
      return {
        sourceId: source.id,
        query,
        ...(args.template === 'custom'
          ? { columns: response.columns, identityColumns: sourceIdentityColumns(columns) }
          : {}),
        rows:
          args.template === 'custom'
            ? response.values.slice(offset, offset + args.maxRows)
            : page.map((row, index) => ({
                service: rowIdentity(row),
                ...(workloadColumns.some((column) => row[column]) && {
                  workload: Object.fromEntries(
                    workloadColumns
                      .filter((column) => row[column])
                      .map((column) => [column, row[column]])
                  ),
                }),
                count: row.count,
                ...(row.newest_minute_count !== undefined
                  ? { newestMinuteCount: Number(row.newest_minute_count) }
                  : {}),
                ...(row.outcome_label ? { outcome: row.outcome_label } : {}),
                firstSeen: row.first_seen,
                lastSeen: row.last_seen,
                ...(Number.isFinite(Date.parse(row.last_seen))
                  ? {
                      lastSeenAgeSeconds: Math.max(
                        0,
                        (Date.now() - Date.parse(row.last_seen)) / 1000
                      ),
                    }
                  : {}),
                sampleSelection:
                  'Representative text, not necessarily the latest row; use firstSeen/lastSeen and time buckets for current state.',
                sample: row.sample.slice(0, 2000),
                ...((): { variants?: string[] } => {
                  const variants = [...new Set([row.sample_low, row.sample_any])].filter(
                    (value) => value && value !== row.sample
                  );
                  return variants.length
                    ? { variants: variants.map((value) => value.slice(0, 1000)) }
                    : {};
                })(),
                evidenceRef: rowRefs[offset + index],
                ...(row.sample.length > 2000 ? { sampleTruncated: true } : {}),
                ...((row['attributes.fluent.tag'] || row['fluent.tag']) &&
                rowIdentity(row).name &&
                rowIdentity(row).name !==
                  (row['resource.attributes.service.name'] ||
                    row['service.name'] ||
                    row.service_name)
                  ? {
                      identityNote: 'Caller resolved from agreeing per-log Fluent tag and dataset.',
                      resourceServiceName: row['resource.attributes.service.name'],
                      fluentTag: row['attributes.fluent.tag'] || row['fluent.tag'],
                      dataset: row['data_stream.dataset'],
                    }
                  : {}),
              })),
        rowRefs: rowRefs.slice(offset, offset + args.maxRows),
        sampling: {
          probability: inlineSampling.length ? null : args.sampleProbability ?? 1,
          ...(inlineSampling.length
            ? { inlineSampling, toolProbability: args.sampleProbability ?? 1 }
            : {}),
          exactCounts: !inlineSampling.length && (args.sampleProbability ?? 1) === 1,
        },
        warnings,
        candidates: [...uniqueCandidates.values()],
        nextAction:
          args.template === 'relationships'
            ? 'Interpret the raw relationship rows yourself; candidates is an optional incomplete helper, not a prerequisite for writing a dependency. Inspect structured target fields and representative categories per service. A category groups messages whose variable parts differ: read sample AND variants, because different targets, endpoints or errors can share one category. If rows are empty, inspect schema/structured fields and widen a targeted historical query before concluding that relationships are unavailable. Persist supported findings with their evidenceRef and honest uncertainty.'
            : undefined,
        truncated: rows.length > offset + args.maxRows,
        hasMore: false,
        nextOffset: null,
        ...(rows.length > args.maxRows
          ? {
              coverageComplete: false,
              nextAction:
                'Result truncated. Narrow the service, operation or time range to inspect omitted rows.',
            }
          : {}),
      };
    }
    const traced = createTracedEsClient({
      client: this.clients.streamDataEsClient,
      logger: this.server.logger,
      plugin: 'significant_events',
    });
    const messageFields = ['message', 'body.text', 'body'].filter((name) => columns.includes(name));
    const needsPatterns =
      messageFields.length > 0 && (args.template === 'novelty' || args.template === 'patterns');
    const patterns = needsPatterns
      ? this.patternInventories.get(inventoryKey) ??
        (await getSigEventsLogPatternsEsql({
          esClient: traced,
          samplingSource: source.view_name,
          start: now - (lookbackMinutes + endOffsetMinutes) * 60000,
          end: now - endOffsetMinutes * 60000,
          fields: messageFields,
        }))
      : [];
    if (needsPatterns) this.patternInventories.set(inventoryKey, patterns);
    patterns.sort((left, right) => left.pattern.localeCompare(right.pattern));
    const infrastructure =
      args.template === 'novelty'
        ? await this.infrastructureInventory(
            source,
            columns,
            undefined,
            lookbackMinutes,
            endOffsetMinutes
          )
        : undefined;
    const patternRefs = this.record(
      source.id,
      patterns.map((pattern) => ({ pattern: pattern.pattern, sample: pattern.sample ?? '' })),
      `CATEGORIZE patterns over ${lookbackMinutes} minutes ending ${endOffsetMinutes} minutes ago`
    );
    const identities = rows
      .map(({ count, ...identity }) => identity)
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));
    const patternId = (pattern: string) =>
      signature({
        pattern: pattern
          .toLowerCase()
          .replace(/\b[0-9]+\b/g, '#')
          .replace(/\s+/g, ' ')
          .trim(),
      });
    const snapshotKey = `${source.id}:${
      args.template === 'novelty'
        ? `novelty:${lookbackMinutes}:${endOffsetMinutes}`
        : args.checkpointKey ?? `${args.template}:${lookbackMinutes}:${endOffsetMinutes}`
    }`;
    const priorCheckpoint = this.checkpoints[snapshotKey];
    const knownPatterns = new Set(priorCheckpoint?.patternSignatures ?? []);
    const newPatterns = patterns.filter(
      (pattern) => !knownPatterns.has(patternId(pattern.pattern))
    );
    const factsSignature = signature({
      explorationContractVersion: 5,
      revision: source.esql_updated_at,
      columns,
      identities,
      infrastructure: infrastructure
        ? [
            ...new Set(
              infrastructure.rows.map(({ count, ...identity }) => {
                const resolved = rowIdentity(identity);
                const canonical = { ...identity };
                for (const identityField of [
                  'resource.attributes.service.name',
                  'service.name',
                  'service_name',
                ])
                  if (identityField in canonical) canonical[identityField] = resolved.name;
                return JSON.stringify(compactResourceRow(canonical));
              })
            ),
          ].sort()
        : undefined,
    });
    const factsChanged = priorCheckpoint?.factsSignature !== factsSignature;
    const patternSignatures = [
      ...new Set([...knownPatterns, ...patterns.map((pattern) => patternId(pattern.pattern))]),
    ]
      .slice(-500)
      .sort();
    const changed = factsChanged || newPatterns.length > 0;
    this.pendingCheckpoints[snapshotKey] = {
      signature: signature({ factsSignature, patternSignatures }),
      checkedAt: new Date().toISOString(),
      factsSignature,
      patternSignatures,
    };
    if (args.template === 'novelty') {
      this.pendingCheckpoints[`${source.id}:novelty`] = this.pendingCheckpoints[snapshotKey];
    }
    const visiblePatterns = args.template === 'novelty' && !factsChanged ? newPatterns : patterns;
    const truncated =
      rows.length > 500 || patterns.length >= 500 || Boolean(infrastructure?.truncated);
    if (args.template === 'novelty') {
      this.examined.add(source.id);
      if (truncated) this.unhealthy.add(source.id);
      else this.unhealthy.delete(source.id);
    }
    const compactIdentity = (row: Record<string, string>) => {
      const groups = [
        ['resource.attributes.service.name', 'service.name', 'service_name'],
        ['resource.attributes.service.namespace', 'service.namespace', 'namespace'],
        ['resource.attributes.service.version', 'service.version'],
        [
          'resource.attributes.deployment.environment.name',
          'deployment.environment.name',
          'deployment.environment',
        ],
        ['resource.attributes.k8s.namespace.name', 'kubernetes.namespace'],
      ];
      return Object.fromEntries(
        groups.flatMap((group) => {
          const name = group.find((key) => row[key]);
          return name ? [[name, row[name]]] : [];
        })
      );
    };
    const includeDetails = changed || args.template !== 'novelty';
    const detailCount =
      args.template === 'novelty' && !factsChanged
        ? visiblePatterns.length
        : Math.max(rows.length, visiblePatterns.length);
    const entityGaps: Array<{
      rowIndex: number;
      name: string;
      namespace: string;
      suggestedId: string;
      evidence: string[];
      evidenceRef: string;
    }> = [];
    if (args.template === 'novelty') {
      const client = await this.clients.getKnowledgeIndicatorClient();
      const { hits } = await client.getFeatures(source.id, { limit: 10000, includeExcluded: true });
      for (const [index, row] of rows.entries()) {
        const nameField = ['service.name', 'resource.attributes.service.name', 'service_name'].find(
          (key) => row[key]
        );
        const namespaceField = [
          'service.namespace',
          'resource.attributes.service.namespace',
          'namespace',
        ].find((key) => row[key]);
        if (!nameField) continue;
        const name = row[nameField];
        const namespace = namespaceField ? row[namespaceField] : '';
        const covered = hits.some(
          (feature) =>
            feature.type === 'entity' &&
            feature.subtype === 'service' &&
            (feature.properties.name ?? feature.properties.service_name) === name &&
            String(feature.properties.service_namespace ?? feature.properties.namespace ?? '') ===
              namespace
        );
        if (!covered)
          entityGaps.push({
            rowIndex: index,
            name,
            namespace,
            suggestedId: normalizeFeatureSlug(`service-${namespace}-${name}`),
            evidenceRef: rowRefs[index],
            evidence: [
              `${nameField}=${name}`,
              ...(namespaceField ? [`${namespaceField}=${namespace}`] : []),
            ],
          });
      }
      this.needsServiceEntities = this.needsServiceEntities || entityGaps.length > 0;
    }
    return {
      sourceId: source.id,
      changed,
      changeReasons: [
        ...(factsChanged ? ['source_facts'] : []),
        ...(newPatterns.length ? ['new_patterns'] : []),
      ],
      newPatternCount: newPatterns.length,
      coverageComplete: !truncated,
      query,
      services:
        includeDetails && (factsChanged || args.template !== 'novelty')
          ? rows.slice(args.offset, args.offset + args.maxRows).map((row, index) => ({
              ...compactIdentity(row),
              evidenceRef: rowRefs[args.offset + index],
            }))
          : [],
      entityGaps: entityGaps
        .filter(({ rowIndex }) => rowIndex >= args.offset && rowIndex < args.offset + args.maxRows)
        .slice(0, 25),
      entityGapCount: entityGaps.length,
      hasMore: args.offset + Math.min(args.maxRows, 8) < detailCount,
      nextOffset:
        args.offset + Math.min(args.maxRows, 8) < detailCount
          ? args.offset + Math.min(args.maxRows, 8)
          : null,
      nextAction: entityGaps.length
        ? 'Save all entityGaps before deeper exploration. Use suggestedId, properties.name and properties.service_namespace. Set evidence=[] and evidence_refs=[evidenceRef] to copy exact source evidence. Upsert at most 25 per call.'
        : undefined,
      serviceGroups: rows.length,
      patterns: includeDetails
        ? visiblePatterns
            .slice(args.offset, args.offset + Math.min(args.maxRows, 8))
            .map((pattern, index) => ({
              ...pattern,
              sample: pattern.sample?.slice(0, 600),
              pattern: pattern.pattern.slice(0, 600),
              evidenceRef: patternRefs[patterns.indexOf(visiblePatterns[args.offset + index])],
            }))
        : [],
      infrastructureGroups: infrastructure?.rows.length,
      infrastructureFields: infrastructure?.fields.filter((name) =>
        infrastructure.rows.some((row) => row[name])
      ),
      infrastructureSummary: infrastructure
        ? {
            totalGroups: infrastructure.rows.length,
            nonNullFields: infrastructure.fields.filter((name) =>
              infrastructure.rows.some((row) => row[name])
            ),
            nextAction: infrastructure.rows.length
              ? 'Infrastructure metadata is present. Use template=infrastructure without fieldSearch to inspect sparse resource rows. Empty Kubernetes subsets do not mean hosts/containers are absent.'
              : 'No non-null infrastructure metadata in this window.',
          }
        : undefined,
      patternGroups: patterns.length,
      detailsTruncated:
        includeDetails &&
        (rows.length > args.offset + args.maxRows ||
          visiblePatterns.length > args.offset + Math.min(args.maxRows, 8)),
      truncated,
      columns: includeDetails
        ? columns.filter(
            (name) =>
              identityFields.includes(name) ||
              ['@timestamp', 'message', 'body.text', 'body'].includes(name)
          )
        : [],
    };
  }

  private async knowledge(args: z.infer<typeof knowledgeSchema>): Promise<ToolResponseStructured> {
    const sourceIds = args.sourceId
      ? [this.source(args.sourceId).id]
      : this.sources.filter((source) => source.enabled).map((source) => source.id);
    const client = await this.clients.getKnowledgeIndicatorClient();
    if (args.action === 'index') {
      if (args.offset || args.queryOffset)
        throw new Error('Use nextCursor to continue an index listing. Offset is for detail reads.');
      const terms = [
        ...new Set(
          (args.query ?? '')
            .toLowerCase()
            .split(/[\s|,]+/)
            .filter(Boolean)
        ),
      ].sort();
      const scope = signature([
        this.request.spaceId,
        [...sourceIds].sort(),
        terms,
        args.kind,
        args.featureType,
      ]);
      const continuation = args.cursor
        ? z
            .object({
              scope: z.literal(scope),
              asOf: z.iso.datetime(),
              after: z.object({
                id: stringSchema,
                sourceId: stringSchema,
                type: z.enum(['feature', 'query']),
              }),
            })
            .parse(JSON.parse(Buffer.from(args.cursor, 'base64url').toString('utf8')))
        : undefined;
      const asOf = continuation?.asOf ?? new Date().toISOString();
      const page = await client.getAgentCatalog({
        sourceIds,
        asOf,
        terms,
        kind: args.kind,
        featureType: args.featureType,
        after: continuation?.after,
        size: args.limit,
        countOnly: args.countOnly,
      });
      const counts = { total: page.total, queryTotal: page.queryTotal, countRelation: 'eq', asOf };
      if (args.countOnly)
        return { ...counts, groups: page.groups, groupsTruncated: page.groupsTruncated };
      return {
        ...counts,
        hasMore: Boolean(page.after),
        nextCursor: page.after
          ? Buffer.from(JSON.stringify({ scope, asOf, after: page.after })).toString('base64url')
          : null,
        records: page.rows
          .filter((row) => row.type === 'feature')
          .map((row) => ({
            sourceId: row['source.id'],
            id: row['feature.slug'],
            title: row.title,
            type: row['feature.type'],
            subtype: row['feature.subtype'],
            confidence: row['feature.confidence'],
            excluded: row.excluded,
          })),
        queryRecords: page.rows
          .filter((row) => row.type === 'query')
          .map((row) => ({
            sourceId: row['source.id'],
            id: row.id,
            title: row.title,
            type: 'query',
            queryType: row['query.query_type'],
            ruleBacked: row['query.rule_backed'],
          })),
      };
    }
    if (args.action === 'read') {
      if (!args.ids?.length)
        throw new Error(
          'Read requires specific KI IDs; call action=index first to list IDs, then read selected ones'
        );
      const ids = args.ids;
      const hits = (
        await Promise.all(
          sourceIds.map((sourceId) =>
            client.getFeatures(sourceId, {
              featureIds: ids,
              includeExcluded: true,
              limit: ids.length,
            })
          )
        )
      ).flatMap((result) => result.hits);
      const selected = hits.slice(args.offset, args.offset + Math.min(args.limit, 5));
      const matchingQueries = (
        await Promise.all(
          sourceIds.map((id) => client.bulkGetQueriesByIds(id, ids, { includeExpired: true }))
        )
      ).flat();
      const selectedQueries = matchingQueries.slice(
        args.offset,
        args.offset + Math.min(args.limit, 5)
      );
      const details = selected.map((feature) =>
        args.includeProvenance
          ? feature
          : {
              ...feature,
              evidence: (feature.evidence ?? []).slice(0, 3),
              evidence_doc_ids: (feature.evidence_doc_ids ?? []).slice(0, 3),
              meta: Object.fromEntries(
                Object.entries(feature.meta ?? {}).filter(
                  ([key]) => !key.startsWith('exploration_')
                )
              ),
              evidenceOmitted: Math.max(0, (feature.evidence?.length ?? 0) - 3),
              provenanceAvailable: true,
            }
      );
      while (details.length > 1 && JSON.stringify(details).length > 10000) details.pop();
      return {
        features: details,
        total: hits.length,
        hasMore: args.offset + details.length < hits.length,
        nextOffset: args.offset + details.length,
        queries: selectedQueries.map((link) => ({
          ...link,
          query: {
            ...link.query,
            evidence: (link.query.evidence ?? []).slice(0, 3),
            evidenceOmitted: Math.max(0, (link.query.evidence?.length ?? 0) - 3),
          },
        })),
        queryTotal: matchingQueries.length,
        queryHasMore: args.offset + selectedQueries.length < matchingQueries.length,
        queryNextOffset: args.offset + selectedQueries.length,
      };
    }
    if (!args.sourceId && sourceIds.length === 1) args.sourceId = sourceIds[0];
    if (!args.sourceId) {
      const groups = new Map<string, NonNullable<typeof args.features>>();
      const ownershipHint =
        'Set top-level sourceId from detection_sources and send one upsert per observing source.';
      if (!args.features?.length || args.queries?.length || args.queriesJson)
        throw new Error(ownershipHint);
      for (const feature of args.features) {
        const owners = new Set(
          feature.evidence_refs?.map((ref) => this.references.get(ref)?.sourceId)
        );
        const [owner] = owners;
        if (owners.size !== 1 || !owner || !sourceIds.includes(owner))
          throw new Error(
            `Cannot determine the source of ${feature.id} from its evidence_refs. ${ownershipHint}`
          );
        const features = groups.get(owner) ?? [];
        features.push(feature);
        groups.set(owner, features);
      }
      if (groups.size === 1) {
        const [sourceId] = groups.keys();
        return this.knowledge({ ...args, sourceId });
      }
      const results: ToolResponseStructured[] = [];
      for (const [sourceId, features] of groups) {
        this.signal.throwIfAborted();
        try {
          results.push(await this.knowledge({ ...args, sourceId, features }));
        } catch (error) {
          this.signal.throwIfAborted();
          results.push({
            sourceId,
            rejected: features.map(({ id }) => ({
              id,
              reason: error instanceof Error ? error.message : String(error),
            })),
          });
        }
      }
      const collect = (key: string) =>
        results.flatMap((result) =>
          Array.isArray(result[key])
            ? result[key].map((entry) => ({ ...entry, sourceId: result.sourceId }))
            : []
        );
      return {
        saved: collect('saved'),
        unchanged: collect('unchanged'),
        rejected: collect('rejected'),
        warnings: collect('warnings'),
        followUp: results.map((result) => result.followUp).find(Boolean),
      };
    }
    let queryInputs: Array<z.infer<typeof queryKiInputSchema>> = args.queries ?? [];
    if (args.queriesJson?.trim()) {
      if (queryInputs.length) throw new Error('Use queries or queriesJson, not both.');
      try {
        queryInputs = z.array(queryKiInputSchema).max(25).parse(JSON.parse(args.queriesJson));
      } catch (error) {
        throw new Error(
          `queriesJson must be a JSON array of at most 25 source-scoped query KIs: ${
            error instanceof Error ? error.message : String(error)
          }`
        );
      }
    }
    if (!args.features?.length && !queryInputs.length)
      throw new Error('Upsert requires features, queries or queriesJson');
    const source = this.source(args.sourceId);
    const existingQueries = queryInputs.length
      ? await client.bulkGetQueriesByIds(
          source.id,
          queryInputs.map(({ id }) => id),
          { includeExpired: true }
        )
      : [];
    const validatedQueries: StreamQuery[] = queryInputs.map((input) => {
      const supplied = input.esql.query.trim();
      const pipeline =
        /^(?:\||WHERE\b|EVAL\b|STATS\b|KEEP\b|DISSECT\b|GROK\b|RENAME\b|DROP\b)/i.test(supplied);
      const query = pipeline
        ? `FROM ${source.view_name} | ${supplied.replace(/^\|\s*/, '')}`
        : supplied;
      validateEsqlQueryForSourceOrThrow({
        esqlQuery: query,
        viewName: source.view_name,
      });
      const type = deriveQueryType(query);
      if (type !== 'stats')
        throw new Error(
          'Knowledge extraction query KIs must be stats queries; match queries can create managed rules.'
        );
      const prior = existingQueries.find(
        ({ query: existingQuery }) => existingQuery.id === input.id
      );
      if (prior?.rule_backed)
        throw new Error(
          `Query ${input.id} belongs to a native rule. Use monitoring_rules to maintain that rule, or choose a separate query KI ID.`
        );
      const owned = !prior || prior.query.evidence?.includes(PROBLEM_AGENT_KNOWLEDGE_MARKER);
      return {
        ...input,
        esql: { query },
        type,
        evidence: [
          ...(input.evidence ?? []).filter((value) => value !== PROBLEM_AGENT_KNOWLEDGE_MARKER),
          ...(owned ? [PROBLEM_AGENT_KNOWLEDGE_MARKER] : []),
        ],
      };
    });
    const { hits: existing } = await client.getFeatures(args.sourceId, {
      limit: 10000,
      includeExcluded: true,
    });
    const validated: BaseFeature[] = [];
    const warnings: Array<{ id: string; ignoredEvidenceRefs: string[]; message: string }> = [];
    const unchanged: Array<{ id: string; type: string }> = [];
    const rejected: Array<{
      id: string;
      reason: string;
      evidence: Array<{ ref: string; actor: string; excerpt: string }>;
    }> = [];
    for (const input of args.features ?? []) {
      const { evidence_refs: evidenceRefs, ...feature } = input;
      feature.properties = Object.fromEntries(
        Object.entries(feature.properties).filter(
          ([, value]) =>
            value !== '' && value != null && (!Array.isArray(value) || value.length > 0)
        )
      );
      const referenced = (evidenceRefs ?? []).map((id) => this.references.get(id));
      const validEvidenceRefs = (evidenceRefs ?? []).filter(
        (id, index) => referenced[index]?.sourceId === args.sourceId
      );
      const ignoredEvidenceRefs = (evidenceRefs ?? []).filter(
        (id) => !validEvidenceRefs.includes(id)
      );
      if (ignoredEvidenceRefs.length)
        warnings.push({
          id: feature.id,
          ignoredEvidenceRefs,
          message:
            'These references are unknown or belong to another source. The KI is still saved, but these references are not copied. Check source ownership and save contracts for different sources in separate calls.',
        });
      const validReferenced = validEvidenceRefs
        .map((id) => this.references.get(id))
        .filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
      if (validReferenced.length) {
        const copied = validReferenced.flatMap((entry) => {
          if (!entry) return [];
          const row = entry.row;
          const actor = [
            'resource.attributes.service.name',
            'service.name',
            'service_name',
            'attributes.fluent.tag',
            'fluent.tag',
          ].find((key) => row[key] && row[key] === rowIdentity(row).name);
          const namespace = [
            'service.namespace',
            'resource.attributes.service.namespace',
            'namespace',
          ].find((key) => row[key]);
          const text = ['message', 'body.text', 'body', 'sample', 'pattern', 'kibana_result'].find(
            (key) => row[key]
          );
          const attributes = Object.entries(row).filter(
            ([key, value]) =>
              value &&
              key !== 'count' &&
              key !== actor &&
              key !== namespace &&
              key !== text &&
              (feature.type === 'infrastructure'
                ? infrastructureField(key)
                : feature.type === 'technology' ||
                  (feature.type === 'schema' && key.startsWith('schema_')))
          );
          const propertyValues = new Set(
            Object.values(feature.properties).flatMap((value) =>
              typeof value === 'string'
                ? [value]
                : Array.isArray(value)
                ? value.filter((item): item is string => typeof item === 'string')
                : []
            )
          );
          const score = ([key, value]: [string, string]): number => {
            if (!propertyValues.has(value)) return 0;
            const resource = feature.subtype?.replace(/^kubernetes_/, '');
            return (
              1 +
              (resource && key.includes(resource) ? 2 : 0) +
              (/(^|\.)(uid|id)$/.test(key) ? 1 : 0)
            );
          };
          attributes.sort((left, right) => score(right) - score(left));
          return [
            ...(actor ? [`${actor}=${row[actor]}`] : []),
            ...(namespace ? [`${namespace}=${row[namespace]}`] : []),
            ...attributes.map(([key, value]) => `${key}=${value}`),
            ...(text ? [row[text].slice(0, 2000)] : []),
          ];
        });
        feature.evidence = [...new Set(copied)].slice(0, 5);
      }
      if (feature.type === 'entity' && feature.subtype === 'service') {
        const name = entityName(feature);
        if (name) feature.properties.name = name;
      }
      const nameProblem = featureNameProblem(feature);
      if (nameProblem) {
        rejected.push({ id: feature.id, reason: nameProblem, evidence: [] });
        continue;
      }
      const normalized = normalizeSubtype(feature.type, feature.subtype, feature.properties);
      feature.subtype = normalized.subtype;
      feature.properties = normalized.properties;
      if (!feature.evidence_doc_ids?.length && validEvidenceRefs.length)
        feature.evidence_doc_ids = await this.resolveDocumentIds(source, validEvidenceRefs);
      const proposedId = normalizeFeatureSlug(feature.id);
      const sameIdentity = (item: BaseFeature): boolean => {
        if (
          item.type !== feature.type ||
          (!['dependency', 'infrastructure'].includes(feature.type) &&
            item.subtype !== feature.subtype)
        )
          return false;
        const resourceKey =
          feature.type === 'infrastructure'
            ? ['container_id', 'host_id', 'pod_uid'].find((key) => feature.properties[key])
            : undefined;
        const fields =
          feature.type === 'dependency'
            ? ['source', 'target', 'source_namespace', 'target_namespace', 'protocol']
            : feature.type === 'entity'
            ? ['name', 'service_namespace']
            : resourceKey
            ? [resourceKey]
            : undefined;
        return Boolean(
          fields &&
            fields.every((key) =>
              key === 'name' && feature.type === 'entity'
                ? Boolean(entityName(feature)) && entityName(item) === entityName(feature)
                : key === 'protocol' && (!item.properties.protocol || !feature.properties.protocol)
                ? true
                : String(item.properties[key] ?? '') === String(feature.properties[key] ?? '')
            )
        );
      };
      const prior = [...validated, ...existing].find(
        (item) =>
          normalizeFeatureSlug(item.id) === proposedId ||
          sameIdentity(item) ||
          (Object.keys(feature.properties).length > 0 && hasSameFingerprint(item, feature))
      );
      const id = prior?.id ?? proposedId;
      const reason =
        prior && prior.type !== feature.type
          ? 'This KI ID already belongs to another type; choose a distinct stable ID.'
          : undefined;
      if (reason) {
        rejected.push({
          id,
          reason,
          evidence: (evidenceRefs ?? []).slice(0, 3).map((ref) => {
            const row = this.references.get(ref)?.row ?? {};
            return {
              ref,
              actor:
                row['service.name'] ||
                row['resource.attributes.service.name'] ||
                row.service_name ||
                '',
              excerpt: (row.message || row['body.text'] || row.body || row.sample || '').slice(
                0,
                500
              ),
            };
          }),
        });
        continue;
      }
      const candidate = {
        ...feature,
        ...(prior && ['dependency', 'infrastructure'].includes(feature.type)
          ? { subtype: prior.subtype }
          : {}),
        id,
        evidence: feature.evidence.slice(0, 5),
        meta: {
          ...feature.meta,
          exploration_run_id: this.run.id,
          ...(validEvidenceRefs.length ? { exploration_evidence_refs: validEvidenceRefs } : {}),
          exploration_queries: [...(this.evidenceQueries.get(args.sourceId) ?? [])].slice(-8),
        },
      };
      if (
        prior?.properties.protocol &&
        !candidate.properties.protocol &&
        candidate.type === 'dependency'
      )
        candidate.properties.protocol = prior.properties.protocol;
      const merged = prior ? mergeFeature(prior, candidate) : candidate;
      if (prior && hasSameFingerprint(prior, merged)) {
        unchanged.push({ id: prior.id, type: prior.type });
        continue;
      }
      const position = validated.findIndex((item) => item.id === id);
      if (position >= 0) validated[position] = merged;
      else validated.push(merged);
    }
    const knownById = new Map<string, BaseFeature>(existing.map((item) => [item.id, item]));
    for (const item of validated) knownById.set(item.id, item);
    const applyPatch = (patch: BaseFeature) => {
      knownById.set(patch.id, patch);
      const position = validated.findIndex((item) => item.id === patch.id);
      if (position >= 0) validated[position] = patch;
      else validated.push(patch);
    };
    if (validated.length) {
      const reported = this.reportedLanguages.get(args.sourceId) ?? new Map<string, string>();
      for (const entity of [...knownById.values()]) {
        if (entity.type !== 'entity' || entity.subtype !== 'service') continue;
        const language = entity.properties.language
          ? undefined
          : reported.get(String(entity.properties.name ?? '').toLowerCase());
        const filter = filterFromEvidence(entity);
        if (language || filter)
          applyPatch({
            ...entity,
            ...(filter ? { filter } : {}),
            properties: { ...entity.properties, ...(language ? { language } : {}) },
          });
      }
      for (const patch of languagePatches([...knownById.values()], [...knownById.values()]))
        applyPatch(patch);
      for (const technology of languageTechnologies([...knownById.values()])) {
        const prior = knownById.get(technology.id);
        if (
          !prior ||
          JSON.stringify(prior.properties.services) !==
            JSON.stringify(technology.properties.services)
        )
          applyPatch(technology);
      }
    }
    if (validated.length) {
      const scopedClient = await this.clients.getKnowledgeIndicatorClient(source);
      await scopedClient.bulk(
        source.id,
        validated.map((feature) => ({
          index: {
            feature: {
              ...feature,
              meta: {
                ...feature.meta,
                problem_agent_owner: existing.some((prior) => prior.id === feature.id)
                  ? existing.find((prior) => prior.id === feature.id)?.meta?.problem_agent_owner
                  : 'problem-agent',
              },
              run_id: this.run.id,
              expires_at: scopedClient.getDefaultExpiresAt(),
            },
          },
        }))
      );
      this.run.written += validated.length;
      if (validated.some((feature) => feature.type === 'entity' && feature.subtype === 'service'))
        this.needsServiceEntities = false;
    }
    const scopedClient = await this.clients.getKnowledgeIndicatorClient(source);
    if (validatedQueries.length) {
      // Standalone measurements must not reconcile unrelated agent-owned metric rules.
      const result = await scopedClient.bulk(
        source.id,
        validatedQueries.map((query) => ({ index: { query: { ...query, rule_backed: false } } }))
      );
      if (result.applied !== validatedQueries.length)
        throw new Error('Not all query KIs were persisted');
      this.run.written += result.applied;
    }
    const followUp = followUpForSavedFeatures(validated, existing, [
      ...(this.observedServices.get(args.sourceId) ?? []),
    ]);
    return {
      ...(followUp ? { followUp } : {}),
      sourceId: args.sourceId,
      saved: validated.map((feature) => ({ id: feature.id, type: feature.type })),
      savedQueries: validatedQueries.map(({ id, title }) => ({
        id,
        title,
        type: 'stats',
        ruleBacked: false,
      })),
      unchanged,
      rejected,
      ...(warnings.length ? { warnings } : {}),
      ...(rejected.length
        ? {
            nextAction:
              'Saved records are already persisted; do not resend them. The only KI upsert rejection is an ID collision with a different KI type. Correct the ID and retry that record.',
          }
        : {}),
    };
  }
}
