/**
 * Stage A governed procedural learning & unified Option contracts (spec 0.5.1).
 *
 * Pure schema descriptors, types, deterministic identity/hash utilities, and
 * structural validators. Contains zero I/O, zero database writes, and zero
 * lifecycle/gate execution side effects.
 *
 * Change Log (0.5.0 -> 0.5.1):
 * - Aligned LearningRun with ADR 0.5.1 Section 6.2: (candidate_id, candidate_version,
 *   evaluation_episode_id), embedded audits: PrequentialAudit[], distinct
 *   learning_evidence_mode / evaluation_evidence_mode, and native-real release validation.
 * - Hardened PublicOptionProjection sanitization, fixed-Horn non-transfer boundaries,
 *   and WhyProvenanceLink merge-parent validation.
 *
 * Change Log (0.5.1 -> 0.6.0 additive):
 * - Kept LEARNING_CONTRACTS_SPEC_VERSION="0.5.1" for PR01A migration-test compatibility
 *   and exported DELEGATED_AUTHORITY_SPEC_VERSION="0.6.0" plus
 *   LEGACY_MODEL_UNKNOWN_COMPAT_VERSION="legacy-model-unknown-compat-v0.6.0".
 * - Added null/uncalibrated unknown-value validators and S2 projection helpers
 *   (validateCandidateUnknownSemantics, projectModelCalibration) without altering
 *   legacy non-nullable Float columns in schema/05_options.cozo or schema/06_models.cozo.
 * - Shared delegated-authority reference contracts live in src/datastore/evidence-envelope.ts
 *   (PR01B) and are reused directly by src/api/procedural-candidates.ts.
 */
import { createHash } from "node:crypto";
import { OPTION_COLUMNS, type ModelRow, type OptionInput, type OptionRow, type SubtaskRow } from "../memory/assets";
import type { ExecutionMode } from "../memory/planner";

export const LEARNING_CONTRACTS_SPEC_VERSION = "0.5.1" as const;
export const DELEGATED_AUTHORITY_SPEC_VERSION = "0.6.0" as const;
export const LEGACY_MODEL_UNKNOWN_COMPAT_VERSION = "legacy-model-unknown-compat-v0.6.0" as const;
export const TRAJECTORY_POLICY_SCHEMA_VERSION = "trajectory-policy-v0.1" as const;
export const FIXED_HORN_RULES_VERSION = "fixed-horn-v0.1" as const;

export interface UnobservedCostModel {
  observed: false;
  monetary: null;
  latency_ms: null;
  tokens?: null;
}

export interface ObservedCostModel {
  observed: true;
  monetary: number | null;
  latency_ms: number | null;
  tokens?: number | null;
}

export interface ModelCalibrationProjection {
  compat_version: typeof LEGACY_MODEL_UNKNOWN_COMPAT_VERSION;
  status: "uncalibrated" | "calibrated";
  observed: boolean;
  achievable_probability: number | null;
  prediction_error: number | null;
  eps_value: number | null;
  eps_source: string;
  cost_model: UnobservedCostModel | ObservedCostModel;
}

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

export const LEARNING_RUN_OUTCOME_STATUSES = [
  "success",
  "failure",
  "blocked",
  "need_more_evidence",
] as const;
export type LearningRunOutcomeStatus = (typeof LEARNING_RUN_OUTCOME_STATUSES)[number];

export interface LearningRun {
  learning_run_id: string;
  candidate_id: string;
  candidate_version: string;
  evaluation_episode_id: string;
  candidate: LearningBundle;
  baseline_id: string;
  learning_evidence_mode: EvidenceMode;
  evaluation_evidence_mode: EvidenceMode;
  learning_evidence_refs: string[];
  held_out_evidence_refs: string[];
  audits: PrequentialAudit[];
  expected_transition: StateTransition | null;
  observed_transition: StateTransition | null;
  outcome: {
    status: LearningRunOutcomeStatus;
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
  implementation_version?: string | null;
  policy_version?: string | null;
  trajectory_scope?: unknown;
  declared_effects?: string[];
}

export interface FixedHornRuleSpec {
  rule_id: FixedHornRuleId;
  rule_version: string;
  generated: false;
  read_only: true;
  description: string;
}

export interface FixedHornAuthorityEffects {
  transfers_support: boolean;
  grants_canonical_fact_status: boolean;
  expands_mandate: boolean;
  expands_budget: boolean;
  grants_execution_authority: boolean;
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

const SENSITIVE_KEY_PATTERN =
  /(raw_payload|raw_observation|secret|password|token|credential|chain_of_thought|private_key|api_key)/i;
const ABSOLUTE_LOCAL_PATH_PATTERN =
  /(?:(?:^|[\s"'=:(]|file:\/\/)\/(home|Users|root|tmp|var|etc|private|Volumes|opt|srv|mnt)\/|(?:^|[\s"'=:(]|file:\/\/\/?)[A-Za-z]:(?:\\|\/(?!\/)))/;

function collectSensitiveOrPathErrors(
  value: unknown,
  pathLabel: string,
  errors: string[],
): void {
  if (typeof value === "string") {
    if (ABSOLUTE_LOCAL_PATH_PATTERN.test(value)) {
      errors.push(`${pathLabel} must not contain absolute local path: ${value}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      collectSensitiveOrPathErrors(value[i], `${pathLabel}[${i}]`, errors);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        errors.push(`${pathLabel} contains forbidden sensitive key: ${key}`);
      }
      collectSensitiveOrPathErrors(entry, `${pathLabel}.${key}`, errors);
    }
  }
}

function sanitizePublicValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value
      .filter((item) => !(typeof item === "string" && ABSOLUTE_LOCAL_PATH_PATTERN.test(item)))
      .map(sanitizePublicValue);
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const clean: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(record)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) continue;
      if (typeof entry === "string" && ABSOLUTE_LOCAL_PATH_PATTERN.test(entry)) continue;
      if (entry !== undefined) {
        clean[key] = sanitizePublicValue(entry);
      }
    }
    return clean;
  }
  return value;
}

export function projectPublicOptionMetadata(
  option: OptionRow,
  metadata?: {
    implementation_version?: string | null;
    policy_version?: string | null;
    trajectory_scope?: unknown;
    declared_effects?: string[];
  },
): PublicOptionProjection {
  const optionRecord = option as unknown as Record<string, unknown>;
  const safeBase: Record<string, unknown> = {};
  for (const col of OPTION_COLUMNS) {
    if (col in optionRecord) {
      safeBase[col] = sanitizePublicValue(optionRecord[col]);
    }
  }
  const fulfillment = fulfillmentForPiType(option.pi_type);
  const projection: PublicOptionProjection = {
    ...(safeBase as unknown as OptionRow),
    fulfillment,
  };
  if (fulfillment === "natural_language") {
    projection.implementation_version = null;
    if (metadata?.policy_version !== undefined) {
      projection.policy_version = metadata.policy_version;
    }
  } else {
    projection.implementation_version = metadata?.implementation_version ?? option.lin_version;
    if (metadata?.policy_version !== undefined) {
      projection.policy_version = metadata.policy_version;
    } else {
      projection.policy_version = null;
    }
  }
  if (metadata?.trajectory_scope !== undefined) {
    projection.trajectory_scope = sanitizePublicValue(metadata.trajectory_scope);
  }
  if (metadata?.declared_effects !== undefined) {
    projection.declared_effects = metadata.declared_effects.filter(
      (effect) => isNonEmptyString(effect) && !ABSOLUTE_LOCAL_PATH_PATTERN.test(effect),
    );
  }
  return projection;
}

export function validatePublicOptionProjection(
  projection: PublicOptionProjection,
): ContractValidationResult {
  const errors: string[] = [];
  const expectedFulfillment = fulfillmentForPiType(projection.pi_type);
  if (projection.fulfillment !== expectedFulfillment) {
    errors.push(
      `fulfillment mismatch for pi_type=${projection.pi_type}: expected ${expectedFulfillment}, got ${projection.fulfillment}`,
    );
  }
  if (!isNonEmptyString(projection.option_id)) {
    errors.push("option_id is required");
  }
  if (!isNonEmptyString(projection.pi_ref)) {
    errors.push("pi_ref is required");
  }
  if (!isNonEmptyString(projection.lin_version)) {
    errors.push("lin_version is required");
  }
  if (projection.fulfillment === "natural_language") {
    if (!isNonEmptyString(projection.policy_version)) {
      errors.push("natural_language projection requires policy_version");
    }
    if (projection.implementation_version !== null && projection.implementation_version !== undefined) {
      errors.push("natural_language projection must not carry a code implementation_version");
    }
    if (projection.trajectory_scope === undefined || projection.trajectory_scope === null) {
      errors.push("natural_language projection requires trajectory_scope");
    }
    if (!Array.isArray(projection.declared_effects)) {
      errors.push("natural_language projection requires declared_effects array");
    }
  } else {
    const implVersion = projection.implementation_version ?? projection.lin_version;
    if (!isNonEmptyString(implVersion)) {
      errors.push("implementation projection requires implementation_version or lin_version");
    }
  }
  collectSensitiveOrPathErrors(projection, "public_option_projection", errors);
  return { ok: errors.length === 0, errors };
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
      source_episode_ids: Array.isArray(pkg.source_episode_ids)
        ? [...pkg.source_episode_ids].sort()
        : [],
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

function validateBundleComponents(
  input: {
    candidate_kind: CandidateKind;
    subtask: unknown;
    option: unknown;
    model: unknown;
  },
  prefix: string,
  errors: string[],
): void {
  const sLabel = `${prefix}subtask`;
  const oLabel = `${prefix}option`;
  const mLabel = `${prefix}model`;
  if (!isRecord(input.subtask) || !isNonEmptyString(input.subtask.subtask_id)) {
    errors.push(`${sLabel}.subtask_id is required`);
  }
  if (!isRecord(input.option) || !isNonEmptyString(input.option.option_id)) {
    errors.push(`${oLabel}.option_id is required`);
  } else if (!isNonEmptyString(input.option.pi_type)) {
    errors.push(`${oLabel}.pi_type is required`);
  } else if (input.candidate_kind === "trajectory_policy" && input.option.pi_type !== "natural_language") {
    errors.push(`trajectory_policy requires ${oLabel}.pi_type="natural_language"`);
  } else if (input.candidate_kind === "concrete_option" && input.option.pi_type === "natural_language") {
    errors.push(`concrete_option cannot use ${oLabel}.pi_type="natural_language"`);
  }
  if (!isRecord(input.model) || !isNonEmptyString(input.model.model_id)) {
    errors.push(`${mLabel}.model_id is required`);
  }
  if (isRecord(input.subtask) && isRecord(input.option) && isNonEmptyString(input.subtask.subtask_id)) {
    if (input.option.subtask_binding !== input.subtask.subtask_id) {
      errors.push(`${oLabel}.subtask_binding must match ${sLabel}.subtask_id`);
    }
  }
  if (isRecord(input.option) && isRecord(input.model)) {
    if (isNonEmptyString(input.model.model_id) && input.option.model_binding !== input.model.model_id) {
      errors.push(`${oLabel}.model_binding must match ${mLabel}.model_id`);
    }
    if (isNonEmptyString(input.option.option_id) && input.model.option_id !== input.option.option_id) {
      errors.push(`${mLabel}.option_id must match ${oLabel}.option_id`);
    }
  }
  validateCandidateUnknownSemantics(
    { option: input.option, model: input.model },
    prefix,
    errors,
  );
}

export function validateCandidateUnknownSemantics(
  input: { option: unknown; model: unknown },
  prefix = "",
  targetErrors?: string[],
): ContractValidationResult {
  const errors = targetErrors ?? [];
  const oLabel = `${prefix}option`;
  const mLabel = `${prefix}model`;

  if (isRecord(input.option)) {
    const optEpsSource = isNonEmptyString(input.option.eps_source)
      ? input.option.eps_source
      : "uncalibrated";
    const optEpsVal = input.option.eps_value;
    if (optEpsSource === "uncalibrated") {
      if (
        optEpsVal !== undefined &&
        optEpsVal !== null &&
        !(typeof optEpsVal === "number" && Number.isFinite(optEpsVal) && optEpsVal === 0.5)
      ) {
        errors.push(`${oLabel}.eps_value must be null (or legacy wire uncalibrated prior) when eps_source="uncalibrated"`);
      }
    } else if (
      typeof optEpsVal !== "number" ||
      !Number.isFinite(optEpsVal) ||
      optEpsVal < 0 ||
      optEpsVal > 1
    ) {
      errors.push(`${oLabel}.eps_value must be an explicit finite number in [0, 1] when eps_source="${optEpsSource}" (cannot synthesize 0.5 for unknown null)`);
    }
  }

  if (isRecord(input.model)) {
    const epsSource = isNonEmptyString(input.model.eps_source)
      ? input.model.eps_source
      : "uncalibrated";
    const claim = isNonEmptyString(input.model.claim) ? input.model.claim : "uncalibrated";
    const hasObservedCalHistory =
      Array.isArray(input.model.calibration_history) &&
      input.model.calibration_history.some((entry) => isRecord(entry) && entry.observed === true);

    if (input.model.cost_model !== undefined && input.model.cost_model !== null) {
      if (!isRecord(input.model.cost_model)) {
        errors.push(`${mLabel}.cost_model must be an object or null`);
      } else if (input.model.cost_model.observed !== true) {
        for (const costField of ["monetary", "latency_ms", "tokens", "cost", "steps"] as const) {
          const v = input.model.cost_model[costField];
          if (v !== undefined && v !== null) {
            errors.push(`${mLabel}.cost_model.${costField} must be null when observed=false (cannot synthesize numeric ${String(v)})`);
          }
        }
      } else {
        let hasFiniteCost = false;
        for (const costField of ["monetary", "latency_ms", "tokens", "cost", "steps"] as const) {
          const v = input.model.cost_model[costField];
          if (v === undefined || v === null) continue;
          if (typeof v !== "number" || !Number.isFinite(v) || v < 0) {
            errors.push(`${mLabel}.cost_model.${costField} must be null or a finite non-negative number`);
          } else {
            hasFiniteCost = true;
          }
        }
        if (!hasFiniteCost) {
          errors.push(`${mLabel}.cost_model with observed=true requires at least one finite non-negative cost measurement`);
        }
      }
    }

    const ap = input.model.achievable_probability;
    const pe = input.model.prediction_error;
    const ev = input.model.eps_value;

    if (epsSource === "uncalibrated") {
      if (hasObservedCalHistory) {
        errors.push(`${mLabel} with eps_source="uncalibrated" cannot carry observed=true calibration_history`);
      }
      if (ap !== undefined && ap !== null && !(typeof ap === "number" && Number.isFinite(ap) && ap === 0)) {
        errors.push(`${mLabel}.achievable_probability must be null when eps_source="uncalibrated"`);
      }
      if (pe !== undefined && pe !== null && !(typeof pe === "number" && Number.isFinite(pe) && pe === 0)) {
        errors.push(`${mLabel}.prediction_error must be null when eps_source="uncalibrated"`);
      }
      if (ev !== undefined && ev !== null && !(typeof ev === "number" && Number.isFinite(ev) && ev === 0.5)) {
        errors.push(`${mLabel}.eps_value must be null when eps_source="uncalibrated"`);
      }
    } else if (epsSource === "inferred-prior" && !hasObservedCalHistory && claim === "uncalibrated") {
      if (typeof ev !== "number" || !Number.isFinite(ev) || ev < 0 || ev > 1) {
        errors.push(`${mLabel}.eps_value must be an explicit finite number in [0, 1] when eps_source="inferred-prior"`);
      }
      if (ap !== undefined && ap !== null && !(typeof ap === "number" && Number.isFinite(ap) && ap === 0)) {
        errors.push(`${mLabel}.achievable_probability must be null when uncalibrated under eps_source="inferred-prior"`);
      }
      if (pe !== undefined && pe !== null && !(typeof pe === "number" && Number.isFinite(pe) && pe === 0)) {
        errors.push(`${mLabel}.prediction_error must be null when uncalibrated under eps_source="inferred-prior"`);
      }
    } else {
      if (typeof ap !== "number" || !Number.isFinite(ap) || ap < 0 || ap > 1) {
        errors.push(`${mLabel}.achievable_probability must be a finite number in [0, 1] for calibrated eps_source="${epsSource}" (unknown null cannot become 0)`);
      }
      if (typeof pe !== "number" || !Number.isFinite(pe) || pe < 0) {
        errors.push(`${mLabel}.prediction_error must be a finite non-negative number for calibrated eps_source="${epsSource}" (unknown null cannot become 0)`);
      }
      if (typeof ev !== "number" || !Number.isFinite(ev) || ev < 0 || ev > 1) {
        errors.push(`${mLabel}.eps_value must be a finite number in [0, 1] for calibrated eps_source="${epsSource}" (unknown null cannot become 0.5)`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

export function projectModelCalibration(
  model: ModelRow | Record<string, unknown>,
): ModelCalibrationProjection {
  const raw = isRecord(model) ? model : {};
  const epsSource = isNonEmptyString(raw.eps_source) ? raw.eps_source : "uncalibrated";
  const claim = isNonEmptyString(raw.claim) ? raw.claim : "uncalibrated";
  const spec = isRecord(raw.evidence_spec) ? raw.evidence_spec : {};
  const specCal = isRecord(spec.calibration) ? spec.calibration : null;
  const hasObservedHistory =
    Array.isArray(raw.calibration_history) &&
    raw.calibration_history.some((entry) => isRecord(entry) && entry.observed === true);

  const isObserved = specCal
    ? specCal.observed === true
    : epsSource !== "uncalibrated" &&
      !(epsSource === "inferred-prior" && !hasObservedHistory && claim === "uncalibrated") &&
      hasObservedHistory;

  const rawCost = isRecord(raw.cost_model) ? raw.cost_model : null;
  const costModel: UnobservedCostModel | ObservedCostModel =
    rawCost && rawCost.observed === true
      ? {
          observed: true,
          monetary: typeof rawCost.monetary === "number" && Number.isFinite(rawCost.monetary) ? rawCost.monetary : null,
          latency_ms: typeof rawCost.latency_ms === "number" && Number.isFinite(rawCost.latency_ms) ? rawCost.latency_ms : null,
          ...(rawCost.tokens !== undefined
            ? { tokens: typeof rawCost.tokens === "number" && Number.isFinite(rawCost.tokens) ? rawCost.tokens : null }
            : {}),
        }
      : {
          observed: false,
          monetary: null,
          latency_ms: null,
        };

  if (!isObserved) {
    const projectedEpsValue =
      specCal && "eps_value" in specCal
        ? (typeof specCal.eps_value === "number" && Number.isFinite(specCal.eps_value) ? specCal.eps_value : null)
        : epsSource === "inferred-prior" && typeof raw.eps_value === "number" && Number.isFinite(raw.eps_value)
          ? raw.eps_value
          : null;
    return {
      compat_version: LEGACY_MODEL_UNKNOWN_COMPAT_VERSION,
      status: "uncalibrated",
      observed: false,
      achievable_probability: null,
      prediction_error: null,
      eps_value: projectedEpsValue,
      eps_source: epsSource,
      cost_model: costModel,
    };
  }

  return {
    compat_version: LEGACY_MODEL_UNKNOWN_COMPAT_VERSION,
    status: "calibrated",
    observed: true,
    achievable_probability:
      typeof raw.achievable_probability === "number" && Number.isFinite(raw.achievable_probability)
        ? raw.achievable_probability
        : null,
    prediction_error:
      typeof raw.prediction_error === "number" && Number.isFinite(raw.prediction_error)
        ? raw.prediction_error
        : null,
    eps_value:
      typeof raw.eps_value === "number" && Number.isFinite(raw.eps_value)
        ? raw.eps_value
        : null,
    eps_source: epsSource,
    cost_model: costModel,
  };
}

export function validateInitialCandidateRow(
  row: ProceduralCandidateRow,
): ContractValidationResult {
  if (!isRecord(row)) {
    return { ok: false, errors: ["candidate row must be an object"] };
  }
  const errors: string[] = [];
  for (const field of ["candidate_id", "source_ref", "package_ref", "idempotency_key"] as const) {
    if (!isNonEmptyString(row[field])) errors.push(`${field} is required`);
  }
  if (!CANDIDATE_KINDS.includes(row.candidate_kind)) {
    errors.push(`invalid candidate_kind: ${String(row.candidate_kind)}`);
  }
  if (!CANDIDATE_SOURCE_KINDS.includes(row.source_kind)) {
    errors.push(`invalid source_kind: ${String(row.source_kind)}`);
  }
  if (!CANDIDATE_STATUSES.includes(row.status)) {
    errors.push(`invalid status: ${String(row.status)}`);
  } else if (row.status !== "proposed") {
    errors.push(`initial candidate status must be "proposed", got "${row.status}"`);
  }
  if (!EVIDENCE_MODES.includes(row.evidence_mode)) {
    errors.push(`invalid evidence_mode: ${String(row.evidence_mode)}`);
  }
  if (row.package_hash !== null) errors.push("initial package_hash must be null before registration");
  if (row.approval_ref !== null) errors.push("initial approval_ref must be null before explicit approval");
  validateBundleComponents(
    {
      candidate_kind: row.candidate_kind,
      subtask: row.proposed_subtask,
      option: row.proposed_option,
      model: row.proposed_model,
    },
    "proposed_",
    errors,
  );
  if (!Number.isFinite(row.created_at) || !Number.isFinite(row.updated_at)) {
    errors.push("created_at and updated_at must be finite numbers");
  }
  return { ok: errors.length === 0, errors };
}

export function validateTrajectoryPolicyPackage(
  pkg: TrajectoryPolicyPackage,
): ContractValidationResult {
  if (!isRecord(pkg)) {
    return { ok: false, errors: ["trajectory_policy package must be an object"] };
  }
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
  } else {
    for (let i = 0; i < pkg.compatible_actions.length; i++) {
      const action = pkg.compatible_actions[i]!;
      if (!isRecord(action as unknown)) {
        errors.push(`compatible_actions[${i}] must be an object`);
        continue;
      }
      if (!isNonEmptyString(action.pi_type)) errors.push(`compatible_actions[${i}].pi_type is required`);
      if (!isNonEmptyString(action.pi_ref)) errors.push(`compatible_actions[${i}].pi_ref is required`);
      if (!isNonEmptyString(action.action_type)) errors.push(`compatible_actions[${i}].action_type is required`);
    }
  }
  const checkPredicates = (list: readonly EffectPredicate[], label: string) => {
    for (let i = 0; i < list.length; i++) {
      const item = list[i]!;
      if (!isRecord(item as unknown)) {
        errors.push(`${label}[${i}] must be an object`);
        continue;
      }
      if (!isNonEmptyString(item.field)) {
        errors.push(`${label}.field is required`);
      }
      if (!EFFECT_PREDICATE_OPS.includes(item.op)) {
        errors.push(`invalid ${label}.op: ${String(item.op)}`);
      }
    }
  };
  if (!Array.isArray(pkg.source_episode_ids)) {
    errors.push("source_episode_ids must be an array");
  }
  if (!Array.isArray(pkg.expected_effects)) {
    errors.push("expected_effects must be an array");
  }
  if (!Array.isArray(pkg.failure_evidence)) {
    errors.push("failure_evidence must be an array");
  }
  checkPredicates(Array.isArray(pkg.expected_effects) ? pkg.expected_effects : [], "expected_effects");
  checkPredicates(Array.isArray(pkg.failure_evidence) ? pkg.failure_evidence : [], "failure_evidence");
  const expectedHash = computeNormalizedPolicyHash(pkg);
  if (pkg.provenance?.normalized_policy_hash !== expectedHash) {
    errors.push("provenance.normalized_policy_hash does not match normalized package contents");
  }
  return { ok: errors.length === 0, errors };
}

export interface LearningRunValidationContext {
  source_episode_ids?: readonly string[];
  existing_conclusive_verdict_keys?: ReadonlySet<string>;
  for_release?: boolean;
  learning_envelope_modes?: readonly EvidenceMode[];
  evaluation_envelope_modes?: readonly EvidenceMode[];
}

function validateStateTransition(
  transition: StateTransition,
  label: string,
  errors: string[],
): void {
  if (!isNonEmptyString(transition.pre_state_ref)) {
    errors.push(`${label}.pre_state_ref is required`);
  }
  if (!Array.isArray(transition.postconditions)) {
    errors.push(`${label}.postconditions must be an array`);
  }
  if (!Array.isArray(transition.invariants)) {
    errors.push(`${label}.invariants must be an array`);
  }
}

function validateLearningBundle(bundle: LearningBundle, errors: string[]): void {
  if (!isRecord(bundle)) {
    errors.push("candidate bundle must be an object");
    return;
  }
  if (!CANDIDATE_KINDS.includes(bundle.candidate_kind)) {
    errors.push(`invalid candidate.candidate_kind: ${String(bundle.candidate_kind)}`);
  }
  if (!isNonEmptyString(bundle.package_ref)) errors.push("candidate.package_ref is required");
  if (!Array.isArray(bundle.premise_ids)) errors.push("candidate.premise_ids must be an array");
  validateBundleComponents(bundle, "candidate.", errors);
}

function validateEnvelopeModes(
  expected: EvidenceMode,
  modes: readonly EvidenceMode[] | undefined,
  label: string,
  errors: string[],
): void {
  if (!modes) return;
  for (const mode of modes) {
    if (mode !== expected) {
      errors.push(`mixed evidence modes in ${label} set require separate envelopes: expected ${expected}, got ${mode}`);
    }
  }
}

export function validateLearningRunIndependence(
  run: LearningRun,
  context: LearningRunValidationContext = {},
): ContractValidationResult {
  if (!isRecord(run)) {
    return { ok: false, errors: ["learning_run must be an object"] };
  }
  const errors: string[] = [];
  for (const field of [
    "learning_run_id",
    "candidate_id",
    "candidate_version",
    "evaluation_episode_id",
    "baseline_id",
  ] as const) {
    if (!isNonEmptyString(run[field])) errors.push(`${field} is required`);
  }
  if (!EVIDENCE_MODES.includes(run.learning_evidence_mode)) {
    errors.push(`invalid learning_evidence_mode: ${String(run.learning_evidence_mode)}`);
  }
  if (!EVIDENCE_MODES.includes(run.evaluation_evidence_mode)) {
    errors.push(`invalid evaluation_evidence_mode: ${String(run.evaluation_evidence_mode)}`);
  }
  validateEnvelopeModes(run.learning_evidence_mode, context.learning_envelope_modes, "learning", errors);
  validateEnvelopeModes(run.evaluation_evidence_mode, context.evaluation_envelope_modes, "evaluation", errors);
  validateLearningBundle(run.candidate, errors);

  const sourceEpisodes = context.source_episode_ids ?? [];
  if (sourceEpisodes.includes(run.evaluation_episode_id)) {
    errors.push(`source episode excluded from independent evaluation: ${run.evaluation_episode_id}`);
  }
  const learningRefs = Array.isArray(run.learning_evidence_refs) ? run.learning_evidence_refs : [];
  const heldOutRefs = Array.isArray(run.held_out_evidence_refs) ? run.held_out_evidence_refs : [];
  if (!Array.isArray(run.learning_evidence_refs)) errors.push("learning_evidence_refs must be an array");
  if (!Array.isArray(run.held_out_evidence_refs)) errors.push("held_out_evidence_refs must be an array");
  if (learningRefs.some((ref) => !isNonEmptyString(ref))) {
    errors.push("learning_evidence_refs entries must be non-empty strings");
  }
  if (heldOutRefs.some((ref) => !isNonEmptyString(ref))) {
    errors.push("held_out_evidence_refs entries must be non-empty strings");
  }

  const learningSet = new Set(learningRefs);
  if (learningSet.has(run.evaluation_episode_id)) {
    errors.push(`evaluation_episode_id cannot be in learning_evidence_refs: ${run.evaluation_episode_id}`);
  }
  const overlap = heldOutRefs.filter((ref) => learningSet.has(ref));
  if (overlap.length > 0) {
    errors.push(`held_out_evidence_refs duplicates learning_evidence_refs: ${overlap.join(", ")}`);
  }
  const sourceLeak = heldOutRefs.filter((ref) => sourceEpisodes.includes(ref));
  if (sourceLeak.length > 0) {
    errors.push(`held_out_evidence_refs includes excluded source episodes: ${sourceLeak.join(", ")}`);
  }

  if (!isRecord(run.outcome)) {
    errors.push("outcome is required");
  } else {
    if (!LEARNING_RUN_OUTCOME_STATUSES.includes(run.outcome.status)) {
      errors.push(`invalid outcome.status: ${String(run.outcome.status)}`);
    }
    if (run.outcome.generator_score !== null) errors.push("outcome.generator_score must be null");
    const indepRef = run.outcome.independent_evidence_ref;
    if (indepRef !== null) {
      if (!isNonEmptyString(indepRef)) {
        errors.push("outcome.independent_evidence_ref must be null or a non-empty string");
      } else if (learningSet.has(indepRef) || sourceEpisodes.includes(indepRef)) {
        errors.push("outcome.independent_evidence_ref cannot reuse learning_evidence_refs or source episodes");
      }
    }
  }

  if (run.expected_transition !== null) validateStateTransition(run.expected_transition, "expected_transition", errors);
  if (run.observed_transition !== null) validateStateTransition(run.observed_transition, "observed_transition", errors);

  if (!Array.isArray(run.audits)) {
    errors.push("audits must be an array");
  } else {
    const seenAuditIds = new Set<string>();
    const seenConclusive = new Set<string>(context.existing_conclusive_verdict_keys ?? []);
    for (let i = 0; i < run.audits.length; i++) {
      const audit = run.audits[i]!;
      if (!isRecord(audit as unknown)) {
        errors.push(`audits[${i}] must be an object`);
        continue;
      }
      if (audit.candidate_id !== run.candidate_id) errors.push(`audits[${i}].candidate_id mismatch`);
      if (audit.candidate_version !== run.candidate_version) errors.push(`audits[${i}].candidate_version mismatch`);
      if (audit.evaluation_episode_id !== run.evaluation_episode_id) errors.push(`audits[${i}].evaluation_episode_id mismatch`);
      if (audit.evidence_mode !== run.evaluation_evidence_mode) errors.push(`audits[${i}].evidence_mode mismatch`);
      if (seenAuditIds.has(audit.audit_id)) {
        errors.push(`duplicate audit_id in LearningRun: ${audit.audit_id}`);
      } else {
        seenAuditIds.add(audit.audit_id);
      }
      errors.push(
        ...validatePrequentialAudit(audit, {
          source_episode_ids: sourceEpisodes,
          existing_conclusive_verdict_keys: seenConclusive,
        }).errors,
      );
      if (audit.status === "supporting" || audit.status === "contradictory") {
        seenConclusive.add(audit.verdict_key);
      }
      if (run.outcome?.status === "success" && audit.status === "contradictory") {
        errors.push('outcome.status="success" contradicts embedded contradictory audit');
      }
    }
  }

  if (context.for_release) {
    if (!isRecord(run.candidate) || !isNonEmptyString(run.candidate.approval_ref)) {
      errors.push("release requires approved candidate (non-empty candidate.approval_ref)");
    }
    if (run.evaluation_evidence_mode !== "real") {
      errors.push(`release requires evaluation_evidence_mode="real", got "${run.evaluation_evidence_mode}"`);
    }
    if (heldOutRefs.length === 0) errors.push("release requires non-empty held_out_evidence_refs");
    if (run.outcome?.status !== "success") {
      errors.push(`release requires outcome.status="success", got "${String(run.outcome?.status)}"`);
    }
    if (!isNonEmptyString(run.outcome?.independent_evidence_ref)) {
      errors.push("release requires non-empty outcome.independent_evidence_ref");
    }
    if (run.expected_transition === null || run.observed_transition === null) {
      errors.push("release requires both expected_transition and observed_transition");
    } else {
      if (run.expected_transition.anticipated_post_state == null) {
        errors.push("release requires expected_transition.anticipated_post_state");
      }
      if (run.observed_transition.actual_post_state == null) {
        errors.push("release requires observed_transition.actual_post_state");
      }
      if (run.observed_transition.pre_state_ref !== run.expected_transition.pre_state_ref) {
        errors.push("release requires matching transition pre_state_ref");
      }
    }
    const hasNativeSupportingExecution =
      Array.isArray(run.audits) &&
      run.audits.some(
        (audit) =>
          isRecord(audit as unknown) &&
          audit.evidence_mode === "real" &&
          audit.status === "supporting" &&
          audit.candidate_id === run.candidate_id &&
          audit.candidate_version === run.candidate_version &&
          audit.evaluation_episode_id === run.evaluation_episode_id &&
          isRecord(run.candidate?.option) &&
          audit.selected_option_id === run.candidate.option.option_id &&
          isNonEmptyString(audit.selected_option_event_id) &&
          Array.isArray(audit.provenance_refs) &&
          audit.provenance_refs.length > 0,
      );
    if (!hasNativeSupportingExecution) {
      errors.push("release requires native real supporting execution evidence for the exact candidate procedure/version");
    }
  }

  return { ok: errors.length === 0, errors };
}

export function validateLearningRunForRelease(
  run: LearningRun,
  context: Omit<LearningRunValidationContext, "for_release"> = {},
): ContractValidationResult {
  return validateLearningRunIndependence(run, { ...context, for_release: true });
}

export function validatePrequentialAudit(
  audit: PrequentialAudit,
  context: {
    source_episode_ids: readonly string[];
    existing_conclusive_verdict_keys?: ReadonlySet<string>;
  },
): ContractValidationResult {
  if (!isRecord(audit)) {
    return { ok: false, errors: ["audit must be an object"] };
  }
  const errors: string[] = [];
  for (const field of [
    "candidate_id",
    "candidate_version",
    "evaluation_episode_id",
    "selected_option_id",
    "selected_option_event_id",
    "predicate_hash",
    "compatibility_version",
  ] as const) {
    if (!isNonEmptyString(audit[field])) errors.push(`audit.${field} is required`);
  }
  if (!EVIDENCE_MODES.includes(audit.evidence_mode)) {
    errors.push(`invalid audit.evidence_mode: ${String(audit.evidence_mode)}`);
  }
  if (!PREQUENTIAL_AUDIT_STATUSES.includes(audit.status)) {
    errors.push(`invalid audit.status: ${String(audit.status)}`);
  }
  if (!Array.isArray(audit.provenance_refs)) errors.push("audit.provenance_refs must be an array");
  const expectedAuditId = deriveAuditId({
    candidate_id: audit.candidate_id,
    candidate_version: audit.candidate_version,
    evaluation_episode_id: audit.evaluation_episode_id,
    selected_option_event_id: audit.selected_option_event_id,
    predicate_hash: audit.predicate_hash,
  });
  if (audit.audit_id !== expectedAuditId) errors.push("audit_id does not match deterministic audit identity");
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
  if (isConclusive && (!Array.isArray(audit.provenance_refs) || audit.provenance_refs.length === 0)) {
    errors.push("conclusive audit requires non-empty provenance_refs");
  }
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
  unsafe_recursion?: boolean;
  unsafe_negation?: boolean;
  raw_cozoscript?: string | null;
}): ContractValidationResult {
  const errors: string[] = [];
  if (rule.rule_id === "R4") {
    errors.push("R4 remains blocked and cannot be modified by Stage A Horn rules");
  }
  if (rule.generated === true) {
    errors.push("arbitrary generated Horn rules cannot activate in Stage A");
  }
  if (rule.unsafe_recursion === true || rule.unsafe_negation === true) {
    errors.push("unsafe recursion or negation in Horn rule is prohibited");
  }
  if (isNonEmptyString(rule.raw_cozoscript)) {
    errors.push("arbitrary raw_cozoscript cannot activate in Stage A fixed Horn rules");
  }
  if (!isFixedHornRuleAllowed(rule.rule_id)) {
    errors.push(`unsupported fixed Horn rule_id: ${rule.rule_id}`);
  } else if (rule.rule_version !== undefined && rule.rule_version !== FIXED_HORN_RULES_VERSION) {
    errors.push(
      `fixed Horn rule_version mismatch: expected ${FIXED_HORN_RULES_VERSION}, got ${rule.rule_version}`,
    );
  }
  return { ok: errors.length === 0, errors };
}

export function validateFixedHornConsequence(result: {
  rule_id: string;
  rule_version?: string;
  generated?: boolean;
  read_only?: boolean;
  authority_effects?: Partial<FixedHornAuthorityEffects>;
}): ContractValidationResult {
  const errors = [
    ...validateFixedHornRuleBoundary({
      rule_id: result.rule_id,
      generated: result.generated,
      rule_version: result.rule_version,
    }).errors,
  ];
  if (result.read_only !== true) errors.push("fixed Horn rules must be read_only=true projections");
  const effects = result.authority_effects;
  if (!effects) {
    errors.push("authority_effects declaration is required");
  } else {
    for (const key of [
      "transfers_support",
      "grants_canonical_fact_status",
      "expands_mandate",
      "expands_budget",
      "grants_execution_authority",
    ] as const) {
      if (effects[key]) errors.push(`fixed Horn consequences must never set ${key}=true`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function validateWhyProvenanceChain(
  links: readonly WhyProvenanceLink[],
  options: { require_complete_chain?: boolean } = {},
): ContractValidationResult {
  if (!Array.isArray(links)) {
    return { ok: false, errors: ["provenance links must be an array"] };
  }
  const errors: string[] = [];
  const seenKinds = new Set<WhyProvenanceKind>();
  for (let i = 0; i < links.length; i++) {
    const link = links[i]!;
    if (!isRecord(link as unknown)) {
      errors.push(`provenance[${i}] must be an object`);
      continue;
    }
    if (!WHY_PROVENANCE_KINDS.includes(link.kind)) {
      errors.push(`invalid provenance kind: ${String(link.kind)}`);
    } else {
      seenKinds.add(link.kind);
    }
    if (!isNonEmptyString(link.ref)) {
      errors.push(`provenance ref is required for kind=${link.kind}`);
    } else if (ABSOLUTE_LOCAL_PATH_PATTERN.test(link.ref)) {
      errors.push(`provenance ref must not contain absolute local path: ${link.ref}`);
    }
    if (link.parent_refs !== undefined) {
      if (!Array.isArray(link.parent_refs)) {
        errors.push(`provenance parent_refs must be an array for kind=${link.kind}`);
      } else {
        for (const parentRef of link.parent_refs) {
          if (!isNonEmptyString(parentRef)) {
            errors.push(`provenance parent_refs entries must be non-empty for kind=${link.kind}`);
          } else if (ABSOLUTE_LOCAL_PATH_PATTERN.test(parentRef)) {
            errors.push(`provenance parent_ref must not contain absolute local path: ${parentRef}`);
          }
        }
      }
    }
    if (link.kind === "merge") {
      if (!Array.isArray(link.parent_refs) || link.parent_refs.length === 0) {
        errors.push("merge provenance link requires non-empty parent_refs");
      }
      if (!isNonEmptyString(link.version)) {
        errors.push("merge provenance link requires version");
      }
      if (!isNonEmptyString(link.hash)) {
        errors.push("merge provenance link requires normalized hash");
      }
      if (!isNonEmptyString(link.metadata?.validator_version)) {
        errors.push("merge provenance link requires metadata.validator_version");
      }
    }
    if (link.kind === "audit") {
      if (!isNonEmptyString(link.version)) {
        errors.push("audit provenance link requires compatibility version");
      }
      if (!isNonEmptyString(link.hash)) {
        errors.push("audit provenance link requires predicate/policy hash");
      }
    }
    if (link.metadata) {
      collectSensitiveOrPathErrors(link.metadata, `provenance[${i}].metadata`, errors);
    }
  }
  if (options.require_complete_chain) {
    for (const requiredKind of ["source", "audit", "approval", "fulfillment", "propagation"] as const) {
      if (!seenKinds.has(requiredKind)) {
        errors.push(`complete provenance chain requires kind=${requiredKind}`);
      }
    }
  }
  return { ok: errors.length === 0, errors };
}
