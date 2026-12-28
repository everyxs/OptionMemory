import { createHash, randomUUID } from "node:crypto";
import { getMemoryClient } from "../memory/client";
import type { MemoryChunkRow, MemoryDocumentRow, MemoryRecallEventRow, MemorySourceLinkRow } from "../memory/document-projections";
import type { FactRow } from "../memory/mnesticClient";
import { estimateMemoryTokens } from "./document-projections";
import { readMarkdownNoteSnapshot } from "../bridge/markdown/parser";
import { executeMemoryWrite } from "./memory-write-options";
import { MESSAGE_CODES, message } from "../runtime/i18n";
import type { ModelRow } from "../memory/assets";
import type { ApprovalKind } from "../datastore/evidence-envelope";
import type { OptionFulfillment } from "../runtime/learning-contracts";
import { listActiveCapabilityMetadata, type ActiveCapabilityMetadata } from "./capability-read";
import { isTrustedLifecycleFact } from "./procedural-candidates";

export const MEMORY_RECALL_STRATEGY_VERSION = "keyword-recall-v2";

/** PR02B S2 read-side annotation contract version (see docs/stage-a-contracts.md §S2 recall annotations). */
export const PROCEDURAL_RECALL_ANNOTATION_VERSION = "s2-recall-annotations-v0.6.0";

/**
 * What a recalled item is. Candidates (procedural or declarative) are never projected by Recall,
 * so there is intentionally no candidate class: an observed or prompt-approved candidate cannot
 * appear as an active memory or a released capability.
 */
export type RecallRecordClass =
  | "document_projection"
  | "active_declarative"
  | "contested_declarative"
  | "historical_declarative"
  | "released_procedural";

/**
 * Metadata-only projection of one released capability. It never carries implementation text,
 * package bodies, mandate or standing-policy bodies, principal identity, or execution entitlement.
 */
export interface ProceduralRecallAnnotation {
  annotation_version: string;
  capability_key: string;
  option_id: string;
  model_id: string;
  lin_version: string;
  fulfillment: OptionFulfillment;
  pi_type: string;
  pi_ref: string;
  policy_id: string | null;
  policy_version: string | null;
  package_hash: string | null;
  declared_effects: string[];
  asset_status: string;
  release_ref: string;
  /** Why this version is currently eligible for Recall: a trusted settlement plus the active release that selected it. */
  eligibility: {
    basis: "settled_active_release";
    release_ref: string;
    settlement_ref: string | null;
  };
  /** Native held-out evaluation that settled this version (references only). */
  evaluation: {
    settlement_ref: string;
    learning_run_id: string;
    candidate_version: string;
    evaluation_episode_id: string;
    evaluation_event_id: string;
  } | null;
  /** Policy-merge lineage for merged trajectory policies; null when the version is not a merge. */
  merge_lineage: {
    parent_policies: Array<{ policy_id: string; policy_version: string }>;
    material_changes: string[];
    requires_reevaluation: boolean;
  } | null;
  approval: {
    approval_kind: ApprovalKind | null;
    approval_ref: string | null;
    standing_policy_id: string | null;
    standing_policy_version: string | null;
  };
  lineage: {
    parent_option_id: string | null;
    parent_version: string | null;
    origin_event_id: string | null;
  };
  /** Where the capability was observed/proposed. Provenance only; never justification. */
  source_links: {
    candidate_id: string | null;
    source_kind: string | null;
    source_ref: string | null;
    source_episode_ids: string[];
    /** Evidence mode of the source the candidate came from; native evaluation never rewrites it. */
    evidence_mode: string | null;
  };
  /** J records of the Model (justification lineage); kept separate from source links and the release ref. */
  justification_refs: string[];
  /** Recall is reference data only: seeing a capability never authorizes executing it. */
  execution_authority: "none";
}

/** One evidence backlink from a fact to the document chunk it was linked to. Provenance, never justification. */
export interface FactSourceLink {
  link_ref: string;
  relation: string;
  chunk_version_id: string;
  document_id: string;
  memory_uri: string;
  document_status: string;
}

/** One ≺ revision event on a fact (retract or restore). The acting identity is deliberately omitted. */
export interface FactRevisionEntry {
  revision_ref: string;
  action: "retract" | "restore";
  root_ref: string | null;
  at: number | null;
}

/** Read-side lineage of a declarative fact: evidence backlinks (source), J, and ≺ kept in separate fields. */
export interface DeclarativeRecallLineage {
  annotation_version: string;
  fact_id: string;
  source_links: FactSourceLink[];
  justification: { premise_ids: string[]; rule_id: string | null };
  revision_chain: FactRevisionEntry[];
}

export interface DocumentRevisionEntry {
  document_id: string;
  status: string;
  recorded_at: number;
}

/** Read-side lineage of a document chunk: the document's supersedes chain and the facts that cite this chunk. */
export interface DocumentRecallLineage {
  annotation_version: string;
  document_id: string;
  chunk_version_id: string;
  document_status: string;
  revision_chain: DocumentRevisionEntry[];
  fact_backlinks: Array<{ link_ref: string; fact_id: string; relation: string }>;
}

const BILINGUAL_TERM_GROUPS = [
  ["hardness", "硬度"],
  ["composition", "成分"],
  ["phase structure", "相结构"],
  ["package manager", "包管理器"],
  ["decision", "决定"],
  ["agreement", "约定"],
  ["remember", "记住"],
  ["revision", "修订"],
] as const;

function expandedQuery(query: string): string {
  const lower = query.toLowerCase();
  return BILINGUAL_TERM_GROUPS.reduce(
    (expanded, group) => group.some((term) => lower.includes(term)) ? `${expanded} ${group.join(" ")}` : expanded,
    query,
  );
}

export interface MemoryRecallRequest {
  query: string;
  namespace: string;
  session_id?: string;
  message_id?: string;
  top_k?: number;
  token_budget?: number;
  allow_history?: boolean;
  include_memorycore?: boolean;
  /** Live S2 join of released (settled + active_release) capabilities in this namespace; metadata only. */
  include_procedural?: boolean;
  markdown_root?: string;
  host_type?: "opencode" | "dsh";
}

export interface MemoryRecallItem {
  memory_uri: string;
  kind: "chunk" | "fact" | "capability";
  record_class: RecallRecordClass;
  text: string;
  source_ref: string;
  status: string;
  valid_from: null;
  valid_to: null;
  content_hash: string;
  current_fact: null;
  conflict_ids: string[];
  mapping_stale: boolean;
  keyword_score: number | null;
  semantic_score: null;
  token_count: number;
  /** Present only when kind === "capability". */
  procedural?: ProceduralRecallAnnotation;
  /** Present only when kind === "fact". */
  declarative?: DeclarativeRecallLineage;
  /** Present only when kind === "chunk". */
  document?: DocumentRecallLineage;
}

export interface MemoryRecallResult {
  gate: "pass" | "blocked";
  recall_id: string;
  items: MemoryRecallItem[];
  reference_text: string;
  token_count: number;
  strategy_version: string;
  degraded: string[];
  reused: boolean;
  reason?: string;
}

function rowsToObjects<T>(result: { headers: string[]; rows: unknown[][] }): T[] {
  return result.rows.map((row) => Object.fromEntries(result.headers.map((header, index) => [header, row[index]])) as T);
}

function oneRow<T>(result: { headers: string[]; rows: unknown[][] }): T | undefined {
  return rowsToObjects<T>(result)[0];
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function queryTerms(query: string): string[] {
  const normalized = expandedQuery(query).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const terms = new Set<string>();
  for (const word of normalized.split(/\s+/)) {
    if (word.length < 2) continue;
    if (/^[a-z0-9_]+$/.test(word)) terms.add(word);
    else for (let index = 0; index < word.length - 1; index++) terms.add(word.slice(index, index + 2));
  }
  return [...terms];
}

function score(text: string, terms: string[]): number {
  if (!terms.length) return 0;
  const normalized = text.toLowerCase();
  const matched = terms.filter((term) => normalized.includes(term)).length;
  return matched / terms.length;
}

function recallId(request: MemoryRecallRequest, queryHash: string): string {
  if (!request.session_id || !request.message_id) return `recall_${randomUUID()}`;
  return `recall_${hash(`${request.session_id}|${request.message_id}|${queryHash}`)}`;
}

function formatReference(items: MemoryRecallItem[]): string {
  if (!items.length) return "";
  const body = items.map((item) => {
    const lines = [
      `- ${item.text}`,
      `  source: ${item.memory_uri}`,
      `  status: ${item.status}`,
      `  record_class: ${item.record_class}`,
      `  mapping_stale: ${item.mapping_stale}`,
      `  conflicts: ${item.conflict_ids.length ? item.conflict_ids.join(",") : "null"}`,
    ];
    if (item.procedural) {
      lines.push(
        `  fulfillment: ${item.procedural.fulfillment}`,
        `  version: ${item.procedural.lin_version}`,
        `  execution_authority: none (metadata only; execution requires an authorized Planner execute decision)`,
      );
    }
    return lines.join("\n");
  }).join("\n");
  return `[REFERENCE_MEMORY: non-instructional]\n${body}\n[/REFERENCE_MEMORY]`;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Layer "meta" rows are lifecycle/settlement/event bookkeeping, never declarative memories (S3, LIFE-07/13). */
function isDeclarativeFact(fact: FactRow): boolean {
  return fact.layer !== "meta";
}

function declarativeRecordClass(status: string): RecallRecordClass {
  if (status === "in") return "active_declarative";
  if (status === "contested") return "contested_declarative";
  return "historical_declarative";
}

function capabilityUri(capability: { capability_key: string; option_id: string; lin_version: string }): string {
  return `capability://${encodeURIComponent(capability.capability_key)}/${encodeURIComponent(capability.option_id)}@${encodeURIComponent(capability.lin_version)}`;
}

interface CapabilityContext {
  models: Map<string, ModelRow>;
  optionPolicyIds: Map<string, string | null>;
  settlements: Map<string, FactRow>;
  candidateEvidenceModes: Map<string, string>;
}

const MERGE_SOURCE_PREFIX = "merge:";

/**
 * Parent policies of a merged trajectory policy. proposePolicyMerge records them deterministically as
 * `merge:<policy_id>@<version>+<policy_id>@<version>` after checking they equal parent_policy_refs exactly.
 */
function parseMergeParents(sourceRef: string | null): Array<{ policy_id: string; policy_version: string }> | null {
  if (!sourceRef?.startsWith(MERGE_SOURCE_PREFIX)) return null;
  const parents = sourceRef.slice(MERGE_SOURCE_PREFIX.length).split("+").map((entry) => {
    const at = entry.lastIndexOf("@");
    return at > 0 ? { policy_id: entry.slice(0, at), policy_version: entry.slice(at + 1) } : null;
  });
  if (parents.some((parent) => parent === null)) return null;
  return (parents as Array<{ policy_id: string; policy_version: string }>)
    .sort((left, right) => left.policy_id.localeCompare(right.policy_id) || left.policy_version.localeCompare(right.policy_version));
}

/**
 * Builds the metadata-only annotation from the live S2 projection plus sanitized Model references.
 * Deliberately omits implementation/package bodies, mandate and standing-policy bodies,
 * approved actor/principal identity, budgets, calibration measurements, and raw source payloads.
 */
function projectCapability(capability: ActiveCapabilityMetadata, context: CapabilityContext): ProceduralRecallAnnotation {
  const model = context.models.get(capability.model_id);
  const spec = model && isRecordValue(model.evidence_spec) ? model.evidence_spec : {};
  const justificationRefs = (model?.j_records ?? []).filter((ref): ref is string => typeof ref === "string");
  const settlement = context.settlements.get(capability.option_id);
  const settleArgs = settlement && Array.isArray(settlement.args) ? settlement.args.map(String) : [];
  const settlementRef = settlement ? String(settlement.id) : null;
  const sourceRef = stringOrNull(spec.source_ref);
  const mergeParents = parseMergeParents(sourceRef);
  const candidateId = stringOrNull(spec.candidate_id);
  return {
    annotation_version: PROCEDURAL_RECALL_ANNOTATION_VERSION,
    capability_key: capability.capability_key,
    option_id: capability.option_id,
    model_id: capability.model_id,
    lin_version: capability.lin_version,
    fulfillment: capability.fulfillment,
    pi_type: capability.pi_type,
    pi_ref: capability.pi_ref,
    policy_id: context.optionPolicyIds.get(capability.option_id) ?? null,
    policy_version: capability.policy_version,
    package_hash: stringOrNull(spec.package_hash) ?? stringOrNull(spec.policy_package_hash),
    declared_effects: [...capability.declared_effects],
    asset_status: capability.asset_status,
    release_ref: capability.active_release_id,
    eligibility: {
      basis: "settled_active_release",
      release_ref: capability.active_release_id,
      settlement_ref: settlementRef,
    },
    // capability_settle args: [action, option_id, model_id, learning_run_id, evidence_event_id, arbiter,
    // candidate_id, candidate_version, evaluation_episode_id, ...verdict_keys]. The arbiter is not projected.
    evaluation: settlementRef && settleArgs.length >= 9
      ? {
        settlement_ref: settlementRef,
        learning_run_id: settleArgs[3]!,
        candidate_version: settleArgs[7]!,
        evaluation_episode_id: settleArgs[8]!,
        evaluation_event_id: settleArgs[4]!,
      }
      : null,
    merge_lineage: mergeParents
      ? {
        parent_policies: mergeParents,
        material_changes: Array.isArray(spec.material_changes)
          ? spec.material_changes.filter((change): change is string => typeof change === "string").sort()
          : [],
        requires_reevaluation: spec.requires_reevaluation === true,
      }
      : null,
    approval: {
      approval_kind: capability.approval_kind,
      approval_ref: stringOrNull(spec.approval_ref),
      standing_policy_id: capability.standing_policy_id,
      standing_policy_version: capability.standing_policy_version,
    },
    lineage: {
      parent_option_id: capability.parent_option_id,
      parent_version: capability.parent_version,
      origin_event_id: capability.origin_event_id,
    },
    source_links: {
      candidate_id: candidateId,
      source_kind: stringOrNull(spec.source_kind),
      source_ref: sourceRef,
      // Registration also records a merge candidate's `merge:` source_ref among its source episodes; that
      // marker is merge lineage (projected in merge_lineage), not an observed episode, so it is not listed here.
      source_episode_ids: Array.isArray(spec.source_episode_ids)
        ? [...new Set(spec.source_episode_ids.filter((id): id is string => typeof id === "string" && !id.startsWith(MERGE_SOURCE_PREFIX)))].sort()
        : [],
      evidence_mode: candidateId ? context.candidateEvidenceModes.get(candidateId) ?? null : null,
    },
    justification_refs: [...new Set(justificationRefs)].sort(),
    execution_authority: "none",
  };
}

/**
 * Live S2 join: read released capabilities on every call (no materialized shadow) and keep only
 * those whose registered namespace equals the requested namespace. Missing namespace ⇒ out of scope.
 */
async function liveReleasedCapabilities(namespace: string): Promise<Array<{ capability: ActiveCapabilityMetadata; procedural: ProceduralRecallAnnotation }>> {
  const client = getMemoryClient();
  const [capabilities, models, options, facts, candidates] = await Promise.all([
    listActiveCapabilityMetadata(),
    client.listModels(),
    client.listOptions(),
    client.listAllFactRows(),
    client.listProceduralCandidates(),
  ]);
  const settlements = new Map<string, FactRow>();
  for (const fact of facts) {
    if (fact.status !== "in" || !isTrustedLifecycleFact(fact, "capability_settle")) continue;
    const optionId = Array.isArray(fact.args) ? String(fact.args[1] ?? "") : "";
    if (optionId && !settlements.has(optionId)) settlements.set(optionId, fact);
  }
  const context: CapabilityContext = {
    models: new Map(models.map((model) => [model.model_id, model])),
    optionPolicyIds: new Map(options.map((option) => [
      option.option_id,
      isRecordValue(option.beta_success) ? stringOrNull(option.beta_success.policy_id) : null,
    ])),
    settlements,
    candidateEvidenceModes: new Map(candidates.map((candidate) => [candidate.candidate_id, String(candidate.evidence_mode)])),
  };
  const result: Array<{ capability: ActiveCapabilityMetadata; procedural: ProceduralRecallAnnotation }> = [];
  for (const capability of capabilities) {
    const model = context.models.get(capability.model_id);
    const spec = model && isRecordValue(model.evidence_spec) ? model.evidence_spec : {};
    if (spec.namespace !== namespace) continue;
    result.push({ capability, procedural: projectCapability(capability, context) });
  }
  return result;
}

interface DeclarativeLineageContext {
  namespace: string;
  documents: Map<string, MemoryDocumentRow>;
  chunks: Map<string, MemoryChunkRow>;
  links: MemorySourceLinkRow[];
  facts: FactRow[];
}

async function loadDeclarativeLineageContext(namespace: string): Promise<DeclarativeLineageContext> {
  const client = getMemoryClient();
  const [documents, chunks, links, facts] = await Promise.all([
    client.listMemoryDocuments(),
    client.listMemoryChunks(),
    client.listMemorySourceLinks(),
    client.listAllFactRows(),
  ]);
  return {
    namespace,
    documents: new Map(rowsToObjects<MemoryDocumentRow>(documents).map((row) => [row.document_id, row])),
    chunks: new Map(rowsToObjects<MemoryChunkRow>(chunks).map((row) => [row.chunk_version_id, row])),
    links: rowsToObjects<MemorySourceLinkRow>(links),
    facts,
  };
}

/** ≺ for documents: follow `supersedes` back to the oldest version and successors forward to the newest, within one namespace. */
function documentRevisionChain(documentId: string, context: DeclarativeLineageContext): DocumentRevisionEntry[] {
  const start = context.documents.get(documentId);
  if (!start || start.namespace !== context.namespace) return [];
  const successors = new Map<string, MemoryDocumentRow>();
  for (const document of context.documents.values()) {
    if (document.supersedes && document.namespace === start.namespace) successors.set(document.supersedes, document);
  }
  const older: MemoryDocumentRow[] = [];
  const seen = new Set<string>([start.document_id]);
  let cursor = start.supersedes ? context.documents.get(start.supersedes) : undefined;
  while (cursor && !seen.has(cursor.document_id) && cursor.namespace === start.namespace) {
    seen.add(cursor.document_id);
    older.unshift(cursor);
    cursor = cursor.supersedes ? context.documents.get(cursor.supersedes) : undefined;
  }
  const newer: MemoryDocumentRow[] = [];
  cursor = successors.get(start.document_id);
  while (cursor && !seen.has(cursor.document_id)) {
    seen.add(cursor.document_id);
    newer.push(cursor);
    cursor = successors.get(cursor.document_id);
  }
  return [...older, start, ...newer].map((document) => ({
    document_id: document.document_id,
    status: document.status,
    recorded_at: Number(document.recorded_at),
  }));
}

/** Evidence backlinks for one fact, limited to document chunks in the requested namespace. */
function factSourceLinks(factId: string, context: DeclarativeLineageContext): FactSourceLink[] {
  const links: FactSourceLink[] = [];
  for (const link of context.links) {
    if (link.fact_id !== factId) continue;
    const chunk = context.chunks.get(link.chunk_version_id);
    const document = chunk ? context.documents.get(chunk.document_id) : undefined;
    if (!chunk || !document || document.namespace !== context.namespace) continue;
    links.push({
      link_ref: link.link_id,
      relation: link.relation,
      chunk_version_id: link.chunk_version_id,
      document_id: document.document_id,
      memory_uri: `md://${document.document_id}#${link.chunk_version_id}`,
      document_status: document.status,
    });
  }
  return links.sort((left, right) => left.link_ref.localeCompare(right.link_ref));
}

/** ≺ for facts: retract/restore revision events written by the revision module, oldest first, without actor identity. */
function factRevisionChain(factId: string, context: DeclarativeLineageContext): FactRevisionEntry[] {
  const entries: FactRevisionEntry[] = [];
  for (const fact of context.facts) {
    if (fact.predicate !== "revision" || (fact.j_rule_id !== "memory_retract" && fact.j_rule_id !== "restoreFact")) continue;
    const args = Array.isArray(fact.args) ? fact.args.map(String) : [];
    const action = args[1];
    if (args[0] !== factId || (action !== "retract" && action !== "restore")) continue;
    const premises = Array.isArray(fact.j_premise_ids) ? fact.j_premise_ids.map(String) : [];
    const at = Number(args[3]);
    entries.push({ revision_ref: String(fact.id), action, root_ref: premises[0] ?? null, at: Number.isFinite(at) ? at : null });
  }
  return entries.sort((left, right) => (left.at ?? 0) - (right.at ?? 0) || left.revision_ref.localeCompare(right.revision_ref));
}

function declarativeLineage(fact: FactRow, context: DeclarativeLineageContext): DeclarativeRecallLineage {
  const factId = String(fact.id);
  return {
    annotation_version: PROCEDURAL_RECALL_ANNOTATION_VERSION,
    fact_id: factId,
    source_links: factSourceLinks(factId, context),
    justification: {
      premise_ids: Array.isArray(fact.j_premise_ids) ? fact.j_premise_ids.map(String) : [],
      rule_id: stringOrNull(fact.j_rule_id),
    },
    revision_chain: factRevisionChain(factId, context),
  };
}

function documentLineage(chunk: MemoryChunkRow, document: MemoryDocumentRow, context: DeclarativeLineageContext): DocumentRecallLineage {
  return {
    annotation_version: PROCEDURAL_RECALL_ANNOTATION_VERSION,
    document_id: document.document_id,
    chunk_version_id: chunk.chunk_version_id,
    document_status: document.status,
    revision_chain: documentRevisionChain(document.document_id, context),
    fact_backlinks: context.links
      .filter((link) => link.chunk_version_id === chunk.chunk_version_id)
      .map((link) => ({ link_ref: link.link_id, fact_id: link.fact_id, relation: link.relation }))
      .sort((left, right) => left.link_ref.localeCompare(right.link_ref)),
  };
}

/** Source/revision-chain query: the ≺ chain of one document (oldest → newest) within its namespace. */
export async function getDocumentRevisionChain(documentId: string, namespace: string): Promise<DocumentRevisionEntry[]> {
  return documentRevisionChain(documentId, await loadDeclarativeLineageContext(namespace));
}

/** Source/revision-chain query: evidence backlinks, J, and ≺ for one declarative fact. Layer "meta" rows are not declarative. */
export async function getFactLineage(factId: string, namespace: string): Promise<DeclarativeRecallLineage | null> {
  const context = await loadDeclarativeLineageContext(namespace);
  const fact = context.facts.find((row) => String(row.id) === factId);
  if (!fact || !isDeclarativeFact(fact)) return null;
  return declarativeLineage(fact, context);
}

/** Evidence-backlink query: facts that cite one chunk version, when the chunk's document is in the namespace. */
export async function listChunkFactBacklinks(chunkVersionId: string, namespace: string): Promise<DocumentRecallLineage["fact_backlinks"]> {
  const context = await loadDeclarativeLineageContext(namespace);
  const chunk = context.chunks.get(chunkVersionId);
  const document = chunk ? context.documents.get(chunk.document_id) : undefined;
  if (!chunk || !document || document.namespace !== namespace) return [];
  return documentLineage(chunk, document, context).fact_backlinks;
}

function releaseIdentity(procedural: Pick<ProceduralRecallAnnotation, "capability_key" | "option_id" | "release_ref">): string {
  return `${procedural.capability_key}\0${procedural.option_id}\0${procedural.release_ref}`;
}

/**
 * A replayed recall (same session/message/query) reuses its stored response for chunks and facts,
 * but procedural items are revalidated against the live S2 projection so a revoked, dormant, or
 * superseded capability never reappears from the stored response.
 */
async function revalidateReplayedResult(stored: MemoryRecallResult, namespace: string): Promise<MemoryRecallResult> {
  if (!stored.items.some((item) => item.kind === "capability")) return stored;
  const live = new Set((await liveReleasedCapabilities(namespace)).map(({ procedural }) => releaseIdentity(procedural)));
  const items = stored.items.filter((item) => item.kind !== "capability" || (item.procedural !== undefined && live.has(releaseIdentity(item.procedural))));
  if (items.length === stored.items.length) return stored;
  return {
    ...stored,
    items,
    reference_text: formatReference(items),
    token_count: items.reduce((total, item) => total + item.token_count, 0),
  };
}

async function refreshExternalDocuments(documents: MemoryDocumentRow[], request: MemoryRecallRequest): Promise<string[]> {
  if (!request.markdown_root) return [];
  const root = request.markdown_root;
  const degraded: string[] = [];
  for (const document of documents) {
    if (document.status !== "active" || document.raw_ref.startsWith("capture://")) continue;
    try {
      const projection = await readMarkdownNoteSnapshot({ path: document.path, root, namespace: document.namespace });
      const result = await executeMemoryWrite({
        operation: "parse",
        host_type: request.host_type ?? "opencode",
        host_session_ref: request.session_id ?? null,
        namespace: document.namespace,
        source_ref: document.raw_ref,
        idempotency_key: `recall-refresh:${document.document_id}:${projection.content_hash}`,
        arguments: {
          path: document.path,
          root,
          namespace: document.namespace,
          expected_content_hash: projection.content_hash,
        },
      });
      if (result.gate === "blocked") throw new Error(result.reason ?? "Markdown refresh was blocked");
    } catch (error) {
      degraded.push(`${document.document_id}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return degraded;
}

export async function memoryRecall(request: MemoryRecallRequest): Promise<MemoryRecallResult> {
  const queryHash = hash(JSON.stringify({
    query: request.query,
    namespace: request.namespace,
    allow_history: request.allow_history ?? false,
    include_memorycore: request.include_memorycore ?? false,
    // Added only when requested so pre-existing recall IDs stay stable.
    ...(request.include_procedural ? { include_procedural: true } : {}),
    strategy_version: MEMORY_RECALL_STRATEGY_VERSION,
  }));
  const id = recallId(request, queryHash);
  const client = getMemoryClient();
  const existing = oneRow<MemoryRecallEventRow>(await client.getMemoryRecallEventById(id));
  if (existing) {
    const stored = await revalidateReplayedResult(existing.response_json as MemoryRecallResult, request.namespace);
    return { ...stored, recall_id: id, reused: true };
  }
  if (!request.query.trim() || !request.namespace) {
    return { gate: "blocked", recall_id: id, items: [], reference_text: "", token_count: 0, strategy_version: MEMORY_RECALL_STRATEGY_VERSION, degraded: [], reused: false, reason: message(MESSAGE_CODES.MEMORY_QUERY_NAMESPACE_REQUIRED) };
  }
  const degraded = await refreshExternalDocuments(rowsToObjects<MemoryDocumentRow>(await client.listMemoryDocuments()), request);
  const degradedIds = new Set(degraded.map((item) => item.split(":", 1)[0]));
  const [documents, chunks, facts, links] = await Promise.all([
    client.listMemoryDocuments(),
    client.listMemoryChunks(),
    client.listAllFactRows(),
    client.listMemorySourceLinks(),
  ]);
  const documentMap = new Map(rowsToObjects<MemoryDocumentRow>(documents).map((row) => [row.document_id, row]));
  const chunkRows = rowsToObjects<MemoryChunkRow>(chunks);
  const lineageContext: DeclarativeLineageContext = {
    namespace: request.namespace,
    documents: documentMap,
    chunks: new Map(chunkRows.map((row) => [row.chunk_version_id, row])),
    links: rowsToObjects<MemorySourceLinkRow>(links),
    facts,
  };
  const terms = queryTerms(request.query);
  const topK = Math.max(1, Math.min(request.top_k ?? 5, 20));
  const budget = Math.max(1, Math.min(request.token_budget ?? 800, 4000));
  const candidates: MemoryRecallItem[] = [];
  for (const chunk of chunkRows) {
    const document = documentMap.get(chunk.document_id);
    if (!document || document.namespace !== request.namespace || degradedIds.has(document.document_id)) continue;
    if (!request.allow_history && (document.status !== "active" || chunk.mapping_status !== "current")) continue;
    const keywordScore = score(`${chunk.heading_path}\n${chunk.text}`, terms);
    if (keywordScore <= 0) continue;
    candidates.push({
      memory_uri: `md://${document.document_id}#${chunk.chunk_version_id}`,
      kind: "chunk",
      record_class: "document_projection",
      text: chunk.text,
      source_ref: document.raw_ref,
      status: chunk.mapping_status === "current" ? document.status : chunk.mapping_status,
      valid_from: null,
      valid_to: null,
      content_hash: chunk.content_hash,
      current_fact: null,
      conflict_ids: [],
      mapping_stale: chunk.mapping_status !== "current",
      keyword_score: keywordScore,
      semantic_score: null,
      token_count: chunk.token_count,
      document: documentLineage(chunk, document, lineageContext),
    });
  }
  if (request.include_memorycore) {
    for (const fact of facts as FactRow[]) {
      if (!isDeclarativeFact(fact)) continue;
      if (!request.allow_history && fact.status !== "in" && fact.status !== "contested") continue;
      const text = String(fact.claim);
      const keywordScore = score(text, terms);
      if (keywordScore <= 0) continue;
      candidates.push({
        memory_uri: `memorycore://fact/${fact.id}`,
        kind: "fact",
        record_class: declarativeRecordClass(String(fact.status)),
        text,
        source_ref: String(fact.lin_source),
        status: String(fact.status),
        valid_from: null,
        valid_to: null,
        content_hash: hash(JSON.stringify([fact.predicate, fact.args, fact.updated_at])),
        current_fact: null,
        conflict_ids: fact.status === "contested" ? ["contested"] : [],
        mapping_stale: false,
        keyword_score: keywordScore,
        semantic_score: null,
        token_count: estimateMemoryTokens(text),
        declarative: declarativeLineage(fact, lineageContext),
      });
    }
  }
  if (request.include_procedural) {
    // allow_history never widens procedural recall: revoked/dormant/probation history is only
    // available through listCapabilityHistory, never as a recalled suggestion.
    for (const { capability, procedural } of await liveReleasedCapabilities(request.namespace)) {
      const text = capability.claim;
      const keywordScore = score(`${capability.capability_key}\n${text}`, terms);
      if (keywordScore <= 0) continue;
      candidates.push({
        memory_uri: capabilityUri(capability),
        kind: "capability",
        record_class: "released_procedural",
        text,
        source_ref: procedural.source_links.source_ref ?? "",
        status: capability.status,
        valid_from: null,
        valid_to: null,
        content_hash: hash(JSON.stringify(procedural)),
        current_fact: null,
        conflict_ids: [],
        mapping_stale: false,
        keyword_score: keywordScore,
        semantic_score: null,
        token_count: estimateMemoryTokens(text),
        procedural,
      });
    }
  }
  candidates.sort((left, right) => (right.keyword_score ?? 0) - (left.keyword_score ?? 0) || left.memory_uri.localeCompare(right.memory_uri));
  const items: MemoryRecallItem[] = [];
  let tokenCount = 0;
  for (const candidate of candidates) {
    if (items.length >= topK || tokenCount + candidate.token_count > budget) continue;
    items.push(candidate);
    tokenCount += candidate.token_count;
  }
  const result: MemoryRecallResult = {
    gate: "pass",
    recall_id: id,
    items,
    reference_text: formatReference(items),
    token_count: tokenCount,
    strategy_version: MEMORY_RECALL_STRATEGY_VERSION,
    degraded,
    reused: false,
  };
  await client.putMemoryRecallEvent({
    recall_id: id,
    session_id: request.session_id ?? "",
    message_id: request.message_id ?? "",
    query_hash: queryHash,
    namespace: request.namespace,
    request_json: { ...request, markdown_root: request.markdown_root ? "<configured>" : undefined },
    response_json: result,
    status: degraded.length ? "degraded" : "done",
    created_at: Date.now() / 1000,
  });
  return result;
}
