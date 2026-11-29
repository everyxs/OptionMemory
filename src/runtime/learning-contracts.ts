/**
 * Stage A governed procedural learning & unified Option contracts (spec 0.5.0).
 *
 * Pure schema descriptors, types, deterministic identity/hash utilities, and
 * structural validators. Contains zero I/O, zero database writes, and zero
 * lifecycle/gate execution side effects.
 */
import { createHash } from "node:crypto";
import type { ModelRow, OptionInput, OptionRow, SubtaskRow } from "../memory/assets";
import type { ExecutionMode } from "../memory/planner";

export const LEARNING_CONTRACTS_SPEC_VERSION = "0.5.0" as const;
export const TRAJECTORY_POLICY_SCHEMA_VERSION = "trajectory-policy-v0.1" as const;
export const FIXED_HORN_RULES_VERSION = "fixed-horn-v0.1" as const;

export const EVIDENCE_MODES = ["real", "simulated", "sidecar"] as const;
export type EvidenceMode = ExecutionMode;

export const CANDIDATE_KINDS = ["concrete_option", "trajectory_policy"] as const;
export type CandidateKind = (typeof CANDIDATE_KINDS)[number];

export const CANDIDATE_SOURCE_KINDS = [
  "markdown",
  "skill",
  "csv",
  "jsonl",
  "trajectory",
] as const;
export type CandidateSourceKind = (typeof CANDIDATE_SOURCE_KINDS)[number];

export const CANDIDATE_STATUSES = [
  "proposed",
  "approved",
  "registered",
  "rejected",
  "evaluating",
  "dormant",
] as const;
export type CandidateStatus = (typeof CANDIDATE_STATUSES)[number];

export const LEARNING_STATUSES = [
  "dormant",
  "observing",
  "candidate_ready",
  "evaluating",
  "probation",
  "active_release",
  "dormant_watch",
] as const;
export type LearningStatus = (typeof LEARNING_STATUSES)[number];

export const OPTION_FULFILLMENTS = ["natural_language", "implementation"] as const;
export type OptionFulfillment = (typeof OPTION_FULFILLMENTS)[number];

export const EFFECT_PREDICATE_OPS = ["eq", "ne", "gt", "ge", "lt", "le"] as const;
export type EffectPredicateOp = (typeof EFFECT_PREDICATE_OPS)[number];

export const PREQUENTIAL_AUDIT_STATUSES = [
  "pending",
  "supporting",
  "contradictory",
  "unresolved",
] as const;
export type PrequentialAuditStatus = (typeof PREQUENTIAL_AUDIT_STATUSES)[number];

export const FIXED_HORN_RULE_IDS = [
  "affected",
  "guidance_eligible",
  "option_retrievable",
  "contested",
] as const;
export type FixedHornRuleId = (typeof FIXED_HORN_RULE_IDS)[number];

export const WHY_PROVENANCE_KINDS = [
  "source",
  "merge",
  "audit",
  "approval",
  "fulfillment",
  "propagation",
] as const;
export type WhyProvenanceKind = (typeof WHY_PROVENANCE_KINDS)[number];

export interface ColumnSpec {
  readonly name: string;
  readonly type: string;
  readonly isKey: boolean;
  readonly nullable: boolean;
}

export interface IndexSpec {
  readonly name: string;
  readonly columns: readonly string[];
}

export interface RelationSchemaSpec {
  readonly relation: string;
  readonly specVersion: string;
  readonly columns: readonly ColumnSpec[];
  readonly indexes: readonly IndexSpec[];
}

export const PROCEDURAL_CANDIDATE_COLUMNS = [
  "candidate_id",
  "candidate_kind",
  "source_kind",
  "source_ref",
  "task_signature",
  "proposed_subtask",
  "proposed_option",
  "proposed_model",
  "package_ref",
  "package_hash",
  "approval_ref",
  "status",
  "evidence_mode",
  "idempotency_key",
  "created_at",
  "updated_at",
] as const;

export type ProceduralCandidateColumn = (typeof PROCEDURAL_CANDIDATE_COLUMNS)[number];

export const PROCEDURAL_CANDIDATE_SCHEMA_SPEC: RelationSchemaSpec = {
  relation: "procedural_candidates",
  specVersion: LEARNING_CONTRACTS_SPEC_VERSION,
  columns: [
    { name: "candidate_id", type: "String", isKey: true, nullable: false },
    { name: "candidate_kind", type: "String", isKey: false, nullable: false },
    { name: "source_kind", type: "String", isKey: false, nullable: false },
    { name: "source_ref", type: "String", isKey: false, nullable: false },
    { name: "task_signature", type: "Json", isKey: false, nullable: false },
    { name: "proposed_subtask", type: "Json", isKey: false, nullable: false },
    { name: "proposed_option", type: "Json", isKey: false, nullable: false },
    { name: "proposed_model", type: "Json", isKey: false, nullable: false },
    { name: "package_ref", type: "String", isKey: false, nullable: false },
    { name: "package_hash", type: "String?", isKey: false, nullable: true },
    { name: "approval_ref", type: "String?", isKey: false, nullable: true },
    { name: "status", type: "String", isKey: false, nullable: false },
    { name: "evidence_mode", type: "String", isKey: false, nullable: false },
    { name: "idempotency_key", type: "String", isKey: false, nullable: false },
    { name: "created_at", type: "Float", isKey: false, nullable: false },
    { name: "updated_at", type: "Float", isKey: false, nullable: false },
  ],
  indexes: [
    { name: "status_idx", columns: ["status"] },
    { name: "idempotency_idx", columns: ["idempotency_key"] },
  ],
} as const;

export const FORBIDDEN_STAGE_A_RELATION_PATTERNS: readonly RegExp[] = [
  /^observations?$/i,
  /^observation_/i,
  /preference/i,
  /shadow/i,
  /profile/i,
  /^prequential_audit/i,
  /^trajectory_polic/i,
  /^nl_polic/i,
];

export interface ProceduralCandidateRow {
  candidate_id: string;
  candidate_kind: CandidateKind;
  source_kind: CandidateSourceKind;
  source_ref: string;
  task_signature: unknown;
  proposed_subtask: SubtaskRow | Record<string, unknown>;
  proposed_option: OptionInput | Record<string, unknown>;
  proposed_model: ModelRow | Record<string, unknown>;
  package_ref: string;
  package_hash: string | null;
  approval_ref: string | null;
  status: CandidateStatus;
  evidence_mode: EvidenceMode;
  idempotency_key: string;
  created_at: number;
  updated_at: number;
}

export interface StateTransition {
  pre_state_ref: string;
  anticipated_post_state: unknown;
  actual_post_state: unknown;
  postconditions: string[];
  invariants: string[];
  critique_ref: string | null;
  drift_ref: string | null;
}

export interface LearningBundle {
  candidate_kind: CandidateKind;
  subtask: SubtaskRow;
  option: OptionInput;
  model: ModelRow;
  premise_ids: string[];
  package_ref: string;
  approval_ref: string | null;
}

export interface LearningRun {
  learning_run_id: string;
  candidate: LearningBundle;
  baseline_id: string;
  learning_evidence_refs: string[];
  held_out_evidence_refs: string[];
  expected_transition: StateTransition | null;
  observed_transition: StateTransition | null;
  outcome: {
    status: "success" | "failure" | "blocked" | "need_more_evidence";
    independent_evidence_ref: string | null;
    generator_score: null;
  };
}

export interface EffectPredicate {
  field: string;
  op: EffectPredicateOp;
  value: string | number | boolean | null;
}

export interface TrajectoryPolicyPackage {
  schema_version: typeof TRAJECTORY_POLICY_SCHEMA_VERSION;
  policy_id: string;
  version: string;
  condition: string;
  policy_text: string;
  trajectory_scope: {
    namespace: string;
    principal_id: string | null;
    task_signature: unknown;
    episode_pattern: string;
    proximity: string[];
  };
  compatible_actions: Array<{
    pi_type: string;
    pi_ref: string;
    action_type: string;
  }>;
  declared_effects: string[];
  expected_effects: EffectPredicate[];
  failure_evidence: EffectPredicate[];
  source_episode_ids: string[];
  parent_policy_refs: Array<{ policy_id: string; version: string }>;
  provenance: {
    generator_ref: string | null;
    validator_version: string;
    merge_rule_version: string | null;
    normalized_policy_hash: string;
  };
}

export interface PrequentialAudit {
  audit_id: string;
  verdict_key: string;
  candidate_id: string;
  candidate_version: string;
  evaluation_episode_id: string;
  selected_option_id: string;
  selected_option_event_id: string;
  predicate_hash: string;
  compatibility_version: string;
  evidence_mode: EvidenceMode;
  status: PrequentialAuditStatus;
  provenance_refs: string[];
}

export interface PublicOptionProjection extends OptionRow {
  fulfillment: OptionFulfillment;
  policy_version?: string | null;
  trajectory_scope?: unknown;
  declared_effects?: string[];
}

export interface FixedHornRuleSpec {
  rule_id: FixedHornRuleId;
  rule_version: string;
  generated: false;
  description: string;
}

export interface WhyProvenanceLink {
  kind: WhyProvenanceKind;
  ref: string;
  version: string | null;
  hash: string | null;
  parent_refs?: string[];
  metadata?: Record<string, string | number | boolean | null>;
}

export interface ContractValidationResult {
  ok: boolean;
  errors: string[];
}

function sortCanonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortCanonical);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry !== undefined) {
        sorted[key] = sortCanonical(entry);
      }
    }
    return sorted;
  }
  return value;
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortCanonical(value));
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function fulfillmentForPiType(piType: string): OptionFulfillment {
  return piType === "natural_language" ? "natural_language" : "implementation";
}

export function projectPublicOptionMetadata(
  option: OptionRow,
  metadata?: {
    policy_version?: string | null;
    trajectory_scope?: unknown;
    declared_effects?: string[];
  },
): PublicOptionProjection {
  const projection: PublicOptionProjection = {
    ...option,
    fulfillment: fulfillmentForPiType(option.pi_type),
  };
  if (metadata?.policy_version !== undefined) {
    projection.policy_version = metadata.policy_version;
  }
  if (metadata?.trajectory_scope !== undefined) {
    projection.trajectory_scope = metadata.trajectory_scope;
  }
  if (metadata?.declared_effects !== undefined) {
    projection.declared_effects = [...metadata.declared_effects];
  }
  return projection;
}

export function deriveCandidateId(input: {
  namespace: string;
  principal_id?: string | null;
  idempotency_key: string;
}): string {
  const digest = sha256Hex(
    canonicalJson({
      namespace: input.namespace,
      principal_id: input.principal_id ?? null,
      idempotency_key: input.idempotency_key,
    }),
  );
  return `cand_${digest.slice(0, 24)}`;
}

export function computeNormalizedPolicyHash(
  pkg: Omit<TrajectoryPolicyPackage, "provenance"> & {
    provenance?: Partial<TrajectoryPolicyPackage["provenance"]>;
  },
): string {
  return sha256Hex(
    canonicalJson({
      schema_version: pkg.schema_version,
      policy_id: pkg.policy_id,
      version: pkg.version,
      condition: pkg.condition,
      policy_text: pkg.policy_text,
      trajectory_scope: pkg.trajectory_scope,
      compatible_actions: pkg.compatible_actions,
      declared_effects: pkg.declared_effects,
      expected_effects: pkg.expected_effects,
      failure_evidence: pkg.failure_evidence,
      source_episode_ids: [...pkg.source_episode_ids].sort(),
      parent_policy_refs: pkg.parent_policy_refs,
    }),
  );
}

export function computePredicateHash(predicates: {
  expected_effects: readonly EffectPredicate[];
  failure_evidence: readonly EffectPredicate[];
}): string {
  return sha256Hex(
    canonicalJson({
      expected_effects: predicates.expected_effects,
      failure_evidence: predicates.failure_evidence,
    }),
  );
}

export function deriveAuditId(input: {
  candidate_id: string;
  candidate_version: string;
  evaluation_episode_id: string;
  selected_option_event_id: string;
  predicate_hash: string;
}): string {
  const digest = sha256Hex(canonicalJson(input));
  return `audit_${digest.slice(0, 24)}`;
}

export function deriveVerdictKey(input: {
  candidate_id: string;
  candidate_version: string;
  evaluation_episode_id: string;
}): string {
  const digest = sha256Hex(canonicalJson(input));
  return `verdict_${digest.slice(0, 24)}`;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validateInitialCandidateRow(
  row: ProceduralCandidateRow,
): ContractValidationResult {
  const errors: string[] = [];
  if (!isNonEmptyString(row.candidate_id)) errors.push("candidate_id is required");
  if (!CANDIDATE_KINDS.includes(row.candidate_kind)) {
    errors.push(`invalid candidate_kind: ${String(row.candidate_kind)}`);
  }
  if (!CANDIDATE_SOURCE_KINDS.includes(row.source_kind)) {
    errors.push(`invalid source_kind: ${String(row.source_kind)}`);
  }
  if (!isNonEmptyString(row.source_ref)) errors.push("source_ref is required");
  if (!isNonEmptyString(row.package_ref)) errors.push("package_ref is required");
  if (!CANDIDATE_STATUSES.includes(row.status)) {
    errors.push(`invalid status: ${String(row.status)}`);
  }
  if (row.status !== "proposed") {
    errors.push(`initial candidate status must be "proposed", got "${row.status}"`);
  }
  if (!EVIDENCE_MODES.includes(row.evidence_mode)) {
    errors.push(`invalid evidence_mode: ${String(row.evidence_mode)}`);
  }
  if (!isNonEmptyString(row.idempotency_key)) errors.push("idempotency_key is required");
  if (row.package_hash !== null) {
    errors.push("initial package_hash must be null before registration");
  }
  if (row.approval_ref !== null) {
    errors.push("initial approval_ref must be null before explicit approval");
  }
  if (!isRecord(row.proposed_subtask)) errors.push("proposed_subtask must be an object");
  if (!isRecord(row.proposed_option)) {
    errors.push("proposed_option must be an object");
  } else {
    if (!isNonEmptyString(row.proposed_option.option_id)) {
      errors.push("proposed_option.option_id is required");
    }
    if (!isNonEmptyString(row.proposed_option.pi_type)) {
      errors.push("proposed_option.pi_type is required");
    } else if (
      row.candidate_kind === "trajectory_policy" &&
      row.proposed_option.pi_type !== "natural_language"
    ) {
      errors.push("trajectory_policy requires proposed_option.pi_type=\"natural_language\"");
    }
  }
  if (!isRecord(row.proposed_model)) {
    errors.push("proposed_model must be an object");
  } else if (!isNonEmptyString(row.proposed_model.model_id)) {
    errors.push("proposed_model.model_id is required");
  }
  if (!Number.isFinite(row.created_at) || !Number.isFinite(row.updated_at)) {
    errors.push("created_at and updated_at must be finite numbers");
  }
  return { ok: errors.length === 0, errors };
}

export function validateTrajectoryPolicyPackage(
  pkg: TrajectoryPolicyPackage,
): ContractValidationResult {
  const errors: string[] = [];
  if (pkg.schema_version !== TRAJECTORY_POLICY_SCHEMA_VERSION) {
    errors.push(`unsupported schema_version: ${String(pkg.schema_version)}`);
  }
  if (!isNonEmptyString(pkg.policy_id)) errors.push("policy_id is required");
  if (!isNonEmptyString(pkg.version)) errors.push("version is required");
  if (!isNonEmptyString(pkg.condition)) errors.push("condition is required");
  if (!isNonEmptyString(pkg.policy_text)) errors.push("policy_text is required");
  if (!isNonEmptyString(pkg.trajectory_scope?.namespace)) {
    errors.push("trajectory_scope.namespace is required");
  }
  if (!isNonEmptyString(pkg.trajectory_scope?.episode_pattern)) {
    errors.push("trajectory_scope.episode_pattern is required");
  }
  if (!Array.isArray(pkg.compatible_actions) || pkg.compatible_actions.length === 0) {
    errors.push("compatible_actions must be a non-empty array");
  }
  const checkPredicates = (list: readonly EffectPredicate[], label: string) => {
    for (const item of list) {
      if (!isNonEmptyString(item.field)) {
        errors.push(`${label}.field is required`);
      }
      if (!EFFECT_PREDICATE_OPS.includes(item.op)) {
        errors.push(`invalid ${label}.op: ${String(item.op)}`);
      }
    }
  };
  checkPredicates(pkg.expected_effects ?? [], "expected_effects");
  checkPredicates(pkg.failure_evidence ?? [], "failure_evidence");
  const expectedHash = computeNormalizedPolicyHash(pkg);
  if (pkg.provenance?.normalized_policy_hash !== expectedHash) {
    errors.push("provenance.normalized_policy_hash does not match normalized package contents");
  }
  return { ok: errors.length === 0, errors };
}

export function validateLearningRunIndependence(
  run: LearningRun,
): ContractValidationResult {
  const errors: string[] = [];
  if (!isNonEmptyString(run.learning_run_id)) errors.push("learning_run_id is required");
  if (!isNonEmptyString(run.baseline_id)) errors.push("baseline_id is required");
  const learningSet = new Set(run.learning_evidence_refs);
  const overlap = run.held_out_evidence_refs.filter((ref) => learningSet.has(ref));
  if (overlap.length > 0) {
    errors.push(`held_out_evidence_refs duplicates learning_evidence_refs: ${overlap.join(", ")}`);
  }
  if (run.outcome.generator_score !== null) {
    errors.push("outcome.generator_score must be null");
  }
  return { ok: errors.length === 0, errors };
}

export function validatePrequentialAudit(
  audit: PrequentialAudit,
  context: {
    source_episode_ids: readonly string[];
    existing_conclusive_verdict_keys?: ReadonlySet<string>;
  },
): ContractValidationResult {
  const errors: string[] = [];
  const expectedAuditId = deriveAuditId({
    candidate_id: audit.candidate_id,
    candidate_version: audit.candidate_version,
    evaluation_episode_id: audit.evaluation_episode_id,
    selected_option_event_id: audit.selected_option_event_id,
    predicate_hash: audit.predicate_hash,
  });
  if (audit.audit_id !== expectedAuditId) {
    errors.push("audit_id does not match deterministic audit identity");
  }
  const expectedVerdictKey = deriveVerdictKey({
    candidate_id: audit.candidate_id,
    candidate_version: audit.candidate_version,
    evaluation_episode_id: audit.evaluation_episode_id,
  });
  if (audit.verdict_key !== expectedVerdictKey) {
    errors.push("verdict_key does not match deterministic candidate/episode verdict identity");
  }
  if (context.source_episode_ids.includes(audit.evaluation_episode_id)) {
    errors.push(`source episode excluded from independent audit: ${audit.evaluation_episode_id}`);
  }
  const isConclusive = audit.status === "supporting" || audit.status === "contradictory";
  if (isConclusive && context.existing_conclusive_verdict_keys?.has(audit.verdict_key)) {
    errors.push(`duplicate conclusive verdict for verdict_key: ${audit.verdict_key}`);
  }
  return { ok: errors.length === 0, errors };
}

export function isFixedHornRuleAllowed(ruleId: string): ruleId is FixedHornRuleId {
  return (FIXED_HORN_RULE_IDS as readonly string[]).includes(ruleId);
}

export function validateFixedHornRuleBoundary(rule: {
  rule_id: string;
  generated?: boolean;
  rule_version?: string;
}): ContractValidationResult {
  const errors: string[] = [];
  if (rule.rule_id === "R4") {
    errors.push("R4 remains blocked and cannot be modified by Stage A Horn rules");
  }
  if (rule.generated === true) {
    errors.push("arbitrary generated Horn rules cannot activate in Stage A");
  }
  if (!isFixedHornRuleAllowed(rule.rule_id)) {
    errors.push(`unsupported fixed Horn rule_id: ${rule.rule_id}`);
  }
  return { ok: errors.length === 0, errors };
}

const SENSITIVE_KEY_PATTERN = /(raw_payload|secret|password|token|credential|chain_of_thought)/i;
const ABSOLUTE_LOCAL_PATH_PATTERN = /(^\/(home|Users|root|tmp|var|etc)\/|[A-Za-z]:\\)/;

export function validateWhyProvenanceChain(
  links: readonly WhyProvenanceLink[],
): ContractValidationResult {
  const errors: string[] = [];
  for (const link of links) {
    if (!WHY_PROVENANCE_KINDS.includes(link.kind)) {
      errors.push(`invalid provenance kind: ${String(link.kind)}`);
    }
    if (!isNonEmptyString(link.ref)) {
      errors.push(`provenance ref is required for kind=${link.kind}`);
    }
    if (ABSOLUTE_LOCAL_PATH_PATTERN.test(link.ref)) {
      errors.push(`provenance ref must not contain absolute local path: ${link.ref}`);
    }
    if (link.metadata) {
      for (const [key, val] of Object.entries(link.metadata)) {
        if (SENSITIVE_KEY_PATTERN.test(key)) {
          errors.push(`provenance metadata contains forbidden sensitive key: ${key}`);
        }
        if (typeof val === "string" && ABSOLUTE_LOCAL_PATH_PATTERN.test(val)) {
          errors.push(`provenance metadata contains absolute local path in ${key}`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
