import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { getMemoryClient } from "../memory/client";
import type { FactRow, NamedRows } from "../memory/mnesticClient";
import type { ModelRow, OptionInput, OptionRow, SubtaskRow } from "../memory/assets";
import type {
  HostEventRow,
  OptionEventRow,
  OptionObservationRow,
  OptionOutcomeRow,
  PlanRunRow,
  PlannerDecisionRow,
  PlannerEventRow,
  SubtaskEventRow,
} from "../memory/planner";
import type { SidecarEventRow } from "../memory/sidecar";
import { factToRow, memory_get } from "./memory";
import { findAffectedFacts } from "./revision";
import type { MandateInput } from "./telemetry";
import {
  findAuthorityDiscrepancies,
  validateAuthorityEvidenceReference,
  validateStandingPolicyReference,
  type ApprovalKind,
  type AuthorityBudget,
  type AuthorityEvidenceReference,
  type AuthorityScope,
  type StandingPolicyReference,
} from "../datastore/evidence-envelope";
import {
  canonicalJson,
  computeNormalizedPolicyHash,
  DELEGATED_AUTHORITY_SPEC_VERSION,
  deriveCandidateId,
  deriveVerdictKey,
  LEGACY_MODEL_UNKNOWN_COMPAT_VERSION,
  projectModelCalibration,
  sha256Hex,
  validateCandidateUnknownSemantics,
  validateFixedHornConsequence,
  validateFixedHornRuleBoundary,
  validateInitialCandidateRow,
  validateLearningRunForRelease,
  validateTrajectoryPolicyPackage,
  type CandidateKind,
  type CandidateSourceKind,
  type EvidenceMode,
  type FixedHornAuthorityEffects,
  type LearningRun,
  type ProceduralCandidateRow,
  type TrajectoryPolicyPackage,
} from "../runtime/learning-contracts";

type ApprovalEvidence = AuthorityEvidenceReference;
type StandingMandatePolicy = StandingPolicyReference;

interface ProceduralAuthorityRequest extends AuthorityScope {
  conflict_refs: string[];
  expected_actor?: string;
  is_new_executable_code?: boolean;
  has_material_changes?: boolean;
  personal?: boolean;
  consent?: "not_required" | "required" | "granted" | "denied";
}

const PROCEDURAL_SENSITIVE_KEY_PATTERN =
  /(raw_payload|raw_observation|secret|password|token|credential|chain_of_thought|private_key|api_key)/i;
const PROCEDURAL_SECRET_VALUE_PATTERN =
  /\bBearer\s+\S+|\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b/;
const HOST_EVENT_REF_PATTERN = /^host_event:\/\/\S+$/i;
const OPERATOR_REF_PATTERN = /^operator:\/\/\S+$/i;
const HOST_POLICY_ACTOR_PATTERN = /^host:\/\/\S+$/i;
const FORBIDDEN_ACTOR_SCHEME_PATTERN = /^(llm|model|agent|assistant|planner|prompt|chat):\/\//i;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/i;

function checkProceduralSensitiveEntries(record: Record<string, unknown>, errors: string[]): void {
  for (const key of Object.keys(record)) {
    if (PROCEDURAL_SENSITIVE_KEY_PATTERN.test(key)) {
      errors.push(`forbidden sensitive field: ${key}`);
    }
    const val = record[key];
    if (typeof val === "string" && PROCEDURAL_SECRET_VALUE_PATTERN.test(val)) {
      errors.push(`${key} must not contain a secret value`);
    }
  }
}

function validateProceduralApprovalEvidence(value: unknown): { ok: boolean; errors: string[] } {
  const base = validateAuthorityEvidenceReference(value);
  const errors = [...base.errors];
  if (!isRecord(value)) return { ok: false, errors };
  checkProceduralSensitiveEntries(value, errors);
  if (typeof value.evidence_ref === "string") {
    if (
      FORBIDDEN_ACTOR_SCHEME_PATTERN.test(value.evidence_ref) ||
      !HOST_EVENT_REF_PATTERN.test(value.evidence_ref)
    ) {
      errors.push("evidence_ref must reference a real host_event:// record (prompt or LLM references confer no authority)");
    }
  }
  if (typeof value.actor_ref === "string" && FORBIDDEN_ACTOR_SCHEME_PATTERN.test(value.actor_ref)) {
    errors.push("actor_ref cannot be an LLM, agent, planner, or prompt actor");
  }
  if (value.approval_kind === "operator" && typeof value.actor_ref === "string" && !OPERATOR_REF_PATTERN.test(value.actor_ref)) {
    errors.push("operator approval requires an operator:// actor_ref");
  }
  if (value.approval_kind === "policy_auto" && typeof value.actor_ref === "string" && !HOST_POLICY_ACTOR_PATTERN.test(value.actor_ref)) {
    errors.push("policy_auto approval requires a host:// policy-engine actor_ref");
  }
  if (
    value.transition !== "declarative_admission" &&
    typeof value.package_hash === "string" &&
    !SHA256_HEX_PATTERN.test(value.package_hash)
  ) {
    errors.push("package_hash must be a 64-character hex SHA-256 digest for procedural transitions");
  }
  if (Array.isArray(value.effects) && value.effects.some((e) => !isNonEmptyString(e) || PROCEDURAL_SECRET_VALUE_PATTERN.test(e))) {
    errors.push("effects entries must be non-empty safe strings");
  }
  if (isRecord(value.budget) && typeof value.budget.unit === "string" && PROCEDURAL_SECRET_VALUE_PATTERN.test(value.budget.unit)) {
    errors.push("budget.unit must not contain a secret value");
  }
  return { ok: errors.length === 0, errors };
}

function validateProceduralStandingPolicy(value: unknown): { ok: boolean; errors: string[] } {
  const base = validateStandingPolicyReference(value);
  const errors = [...base.errors];
  if (!isRecord(value)) return { ok: false, errors };
  checkProceduralSensitiveEntries(value, errors);
  if (typeof value.issuer_ref === "string" && !OPERATOR_REF_PATTERN.test(value.issuer_ref)) {
    errors.push("standing mandate issuer_ref must be an operator:// host reference");
  }
  if (
    Array.isArray(value.allowed_effects) &&
    value.allowed_effects.some((e) => !isNonEmptyString(e) || PROCEDURAL_SECRET_VALUE_PATTERN.test(e))
  ) {
    errors.push("allowed_effects entries must be non-empty safe strings");
  }
  if (isRecord(value.budget) && typeof value.budget.unit === "string" && PROCEDURAL_SECRET_VALUE_PATTERN.test(value.budget.unit)) {
    errors.push("budget.unit must not contain a secret value");
  }
  return { ok: errors.length === 0, errors };
}

function evaluateProceduralAuthority(input: {
  evidence: unknown;
  standing_policy: unknown;
  request: ProceduralAuthorityRequest;
  evaluated_at: number;
}): {
  ok: boolean;
  approval_kind?: ApprovalKind;
  evidence?: ApprovalEvidence;
  standing_policy?: StandingMandatePolicy | null;
  discrepancies: string[];
} {
  const { request } = input;
  if (!Number.isFinite(input.evaluated_at)) return { ok: false, discrepancies: ["evaluated_at_invalid"] };
  if (!isRecord(request)) return { ok: false, discrepancies: ["request_invalid"] };
  if (request.transition === "declarative_admission") {
    return { ok: false, discrepancies: ["declarative_admission_cannot_grant_procedural_authority"] };
  }
  if (request.personal === true && (request.consent !== "granted" || !isNonEmptyString(request.principal_id))) {
    return { ok: false, discrepancies: ["missing_personal_consent"] };
  }
  if (!validateProceduralApprovalEvidence(input.evidence).ok) {
    return { ok: false, discrepancies: ["evidence_invalid"] };
  }
  const evidence = input.evidence as ApprovalEvidence;

  const baseDiscrepancies = findAuthorityDiscrepancies({
    evidence,
    standing_policy: input.standing_policy,
    evaluated_at: input.evaluated_at,
    request: {
      transition: request.transition,
      candidate_id: request.candidate_id,
      candidate_version: request.candidate_version,
      package_hash: request.package_hash,
      namespace: request.namespace,
      principal_id: request.principal_id,
      task_family: request.task_family,
      procedure_family: request.procedure_family,
      effects: request.effects,
      budget: request.budget,
      conflict_refs: request.conflict_refs,
    },
  }).discrepancies;

  const codes = [...baseDiscrepancies];
  if (request.expected_actor !== undefined && evidence.actor_ref !== request.expected_actor) {
    codes.push("actor_mismatch");
  }
  if (
    request.budget !== null &&
    evidence.budget !== null &&
    (request.budget.limit <= 0 || evidence.budget.limit <= 0) &&
    !codes.includes("budget_exceeded")
  ) {
    codes.push("budget_exceeded");
  }

  if (evidence.approval_kind === "operator") {
    return { ok: codes.length === 0, approval_kind: "operator", evidence, standing_policy: null, discrepancies: codes };
  }

  if (request.is_new_executable_code === true) {
    codes.push("new_executable_code_requires_operator_escalation");
  }
  if (request.has_material_changes === true) {
    codes.push("material_change_requires_operator_escalation");
  }
  if (input.standing_policy === null || input.standing_policy === undefined) {
    if (!codes.includes("policy_missing")) codes.push("policy_missing");
    return { ok: false, discrepancies: codes };
  }
  if (!validateProceduralStandingPolicy(input.standing_policy).ok) {
    if (!codes.includes("policy_invalid")) codes.push("policy_invalid");
    return { ok: false, discrepancies: codes };
  }
  const policy = input.standing_policy as StandingMandatePolicy;
  if (
    policy.budget !== null &&
    (policy.budget.limit <= 0 ||
      (request.budget !== null && request.budget.limit <= 0) ||
      (evidence.budget !== null &&
        (evidence.budget.unit !== policy.budget.unit || evidence.budget.limit > policy.budget.limit))) &&
    !codes.includes("policy_budget_exceeded")
  ) {
    codes.push("policy_budget_exceeded");
  }
  return {
    ok: codes.length === 0,
    approval_kind: "policy_auto",
    evidence,
    standing_policy: policy,
    discrepancies: codes,
  };
}

export const BUILTIN_OPTION_IDS: ReadonlySet<string> = new Set([
  "memory_capture",
  "memory_revise",
  "memory_parse_markdown_note",
  "legacy_parse_csv",
]);

export const BUILTIN_LIN_SOURCES: ReadonlySet<string> = new Set([
  "memory-write-options",
  "legacy",
  "builtin",
]);

export function isBuiltinExecutionChannel(asset: {
  option_id?: unknown;
  lin_source?: unknown;
}): boolean {
  const optionId = typeof asset.option_id === "string" ? asset.option_id : "";
  const linSource = typeof asset.lin_source === "string" ? asset.lin_source : "";
  return BUILTIN_OPTION_IDS.has(optionId) || BUILTIN_LIN_SOURCES.has(linSource);
}

export interface PackageFileEntry {
  relativePath: string;
  content: string | Buffer;
}

export function computeSkillPackageHash(files: readonly PackageFileEntry[]): string {
  if (!Array.isArray(files) || files.length === 0) {
    throw new Error("skill package must contain at least one file");
  }
  const normalized = files.map((file) => {
    const cleanPath = file.relativePath.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!cleanPath || cleanPath.split("/").includes("..") || isAbsolute(file.relativePath)) {
      throw new Error(`invalid package relative path: ${file.relativePath}`);
    }
    const buf = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content, "utf8");
    const contentDigest = sha256Hex(buf.toString("base64"));
    return { path: cleanPath, bytes: buf.length, sha256: contentDigest };
  });
  normalized.sort((a, b) => a.path.localeCompare(b.path));
  return sha256Hex(canonicalJson({ kind: "skill-package-v1", files: normalized }));
}

function readLocalPackageFiles(packageRef: string): PackageFileEntry[] | null {
  if (!packageRef || packageRef.includes("://") || packageRef.includes("..")) return null;
  const resolved = resolve(packageRef);
  const workspaceRoot = resolve(".");
  const relToRoot = relative(workspaceRoot, resolved);
  if (relToRoot.startsWith("..") || isAbsolute(relToRoot)) return null;
  if (!existsSync(resolved)) return null;
  const stats = statSync(resolved);
  const targetDir = stats.isDirectory() ? resolved : resolve(resolved, "..");
  const files: PackageFileEntry[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        files.push({
          relativePath: relative(targetDir, full).replace(/\\/g, "/"),
          content: readFileSync(full),
        });
      }
    }
  };
  walk(targetDir);
  return files.length > 0 ? files : null;
}

function rowsToObjects<T>(result: NamedRows): T[] {
  return result.rows.map(
    (row) => Object.fromEntries(result.headers.map((header, index) => [header, row[index]])) as T,
  );
}

function oneRow<T>(result: { headers: string[]; rows: unknown[][] }): T | undefined {
  if (!result.rows.length) return undefined;
  return Object.fromEntries(
    result.headers.map((header, index) => [header, result.rows[0]![index]]),
  ) as T;
}

function deterministicFactId(prefix: string, seed: unknown): string {
  return `${prefix}_${sha256Hex(canonicalJson(seed)).slice(0, 32)}`;
}

const LIFECYCLE_FACT_SOURCE = "stage-a-governed-lifecycle";
const LIFECYCLE_FACT_RULE = "stage_a_governed_lifecycle";
const LIFECYCLE_FACT_VERIFY = "stage-a-lifecycle-v0.6.0";
const TRUSTED_LIFECYCLE_VERIFY_VERSIONS = new Set([
  "stage-a-lifecycle-v0.5.1",
  LIFECYCLE_FACT_VERIFY,
]);

const TRUSTED_LIFECYCLE_ACTIONS: Record<string, { predicate: "governance" | "revision"; prefix: string }> = {
  candidate_approve: { predicate: "governance", prefix: "gov_approve_" },
  candidate_register: { predicate: "governance", prefix: "gov_register_" },
  capability_settle: { predicate: "governance", prefix: "gov_settle_" },
  active_release: { predicate: "governance", prefix: "gov_release_" },
  capability_revoke: { predicate: "governance", prefix: "gov_revoke_" },
  demotion_index: { predicate: "revision", prefix: "rev_demotion_" },
};

export function isTrustedLifecycleFact(fact: FactRow, expectedAction?: string): boolean {
  if (fact.layer !== "meta") return false;
  if (fact.lin_source !== LIFECYCLE_FACT_SOURCE) return false;
  if (fact.j_rule_id !== LIFECYCLE_FACT_RULE) return false;
  if (typeof fact.verify !== "string" || !TRUSTED_LIFECYCLE_VERIFY_VERSIONS.has(fact.verify)) return false;
  const args = Array.isArray(fact.args) ? fact.args.map(String) : [];
  const action = args[0] ?? "";
  if (expectedAction && action !== expectedAction) return false;
  const spec = TRUSTED_LIFECYCLE_ACTIONS[action];
  if (!spec) return false;
  if (fact.predicate !== spec.predicate) return false;
  return String(fact.id ?? "").startsWith(spec.prefix);
}

function makeGovernanceFactRow(input: {
  id: string;
  predicate: "governance" | "revision";
  args: string[];
  claim: string;
  actor: string;
  premiseIds?: string[];
  ruleId?: string;
  status?: "in" | "archived";
}): FactRow {
  return factToRow(input.id, {
    predicate: input.predicate,
    args: input.args,
    claim: input.claim,
    layer: "meta",
    jPremiseIds: input.premiseIds ?? [],
    jRuleId: input.ruleId ?? LIFECYCLE_FACT_RULE,
    epsType: "confidence",
    epsValue: 1,
    epsSource: "event-log",
    linSource: LIFECYCLE_FACT_SOURCE,
    linVersion: DELEGATED_AUTHORITY_SPEC_VERSION,
    linTheta: null,
    linActor: input.actor,
    verify: LIFECYCLE_FACT_VERIFY,
    status: input.status ?? "in",
  });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeSubtaskRow(raw: Record<string, unknown>): SubtaskRow {
  return {
    subtask_id: String(raw.subtask_id),
    goal: String(raw.goal ?? ""),
    context: raw.context ?? {},
    status: String(raw.status ?? "active"),
    utility_queries: Number.isInteger(raw.utility_queries) ? Number(raw.utility_queries) : 0,
    lin_source: String(raw.lin_source ?? "stage-a-candidate"),
    lin_version: String(raw.lin_version ?? "1.0"),
    lin_theta: typeof raw.lin_theta === "string" ? raw.lin_theta : null,
    lin_actor: String(raw.lin_actor ?? "stage-a-lifecycle"),
  };
}

function sanitizeProposedOptionForCandidate(raw: unknown): OptionInput | Record<string, unknown> {
  if (!isRecord(raw)) return raw as Record<string, unknown>;
  const epsSource = isNonEmptyString(raw.eps_source) ? raw.eps_source : "uncalibrated";
  const clone: Record<string, unknown> = { ...raw };
  if ("eps_value" in clone || "eps_source" in clone) {
    clone.eps_source = epsSource;
    if (epsSource === "uncalibrated") {
      clone.eps_value = null;
    }
  }
  return clone;
}

function sanitizeProposedModelForCandidate(raw: unknown): ModelRow | Record<string, unknown> {
  if (!isRecord(raw)) return raw as Record<string, unknown>;
  if (Object.keys(raw).every((k) => k === "model_id" || k === "option_id")) {
    return { ...raw };
  }
  const epsSource = isNonEmptyString(raw.eps_source) ? raw.eps_source : "uncalibrated";
  const claim = isNonEmptyString(raw.claim) ? raw.claim : "uncalibrated";
  const hasObservedHistory =
    Array.isArray(raw.calibration_history) &&
    raw.calibration_history.some((entry) => isRecord(entry) && entry.observed === true);
  const clone: Record<string, unknown> = { ...raw, eps_source: epsSource, claim };

  if (epsSource === "uncalibrated") {
    clone.achievable_probability = null;
    clone.prediction_error = null;
    clone.eps_value = null;
    clone.calibration_history = [
      { observed: false, achievable_probability: null, prediction_error: null, eps_value: null },
    ];
  } else if (epsSource === "inferred-prior" && !hasObservedHistory && claim === "uncalibrated") {
    clone.achievable_probability = null;
    clone.prediction_error = null;
    clone.calibration_history = [
      {
        observed: false,
        achievable_probability: null,
        prediction_error: null,
        eps_value: typeof raw.eps_value === "number" && Number.isFinite(raw.eps_value) ? raw.eps_value : null,
      },
    ];
  }

  if (!isRecord(raw.cost_model) || raw.cost_model.observed !== true) {
    clone.cost_model = { observed: false, monetary: null, latency_ms: null };
  }
  return clone;
}

function normalizeOptionRow(
  raw: Record<string, unknown>,
  extraBetaMeta?: Record<string, unknown>,
): OptionRow {
  const rawBeta = isRecord(raw.beta_success) ? raw.beta_success : {};
  const epsSource = isNonEmptyString(raw.eps_source) ? raw.eps_source : "uncalibrated";
  // Legacy schema/05_options.cozo requires a non-nullable Float wire value; uncalibrated rows
  // carry eps_source="uncalibrated" and project eps_value=null through projectModelCalibration / S2 reads.
  const wireEpsValue =
    epsSource === "uncalibrated"
      ? 0.5
      : Number(raw.eps_value);
  return {
    option_id: String(raw.option_id),
    claim: String(raw.claim ?? raw.option_id),
    layer: String(raw.layer ?? "option"),
    option_type: (raw.option_type as OptionRow["option_type"]) ?? "atomic",
    template_id: typeof raw.template_id === "string" ? raw.template_id : null,
    i_preconditions: raw.i_preconditions ?? {},
    pi_type: String(raw.pi_type),
    pi_ref: String(raw.pi_ref),
    pi_fallback: String(raw.pi_fallback ?? "none"),
    beta_success: extraBetaMeta ? { ...rawBeta, ...extraBetaMeta } : rawBeta,
    beta_output_schema: raw.beta_output_schema ?? { type: "object" },
    rule_ref: typeof raw.rule_ref === "string" ? raw.rule_ref : null,
    j_premise_ids: Array.isArray(raw.j_premise_ids) ? raw.j_premise_ids.map(String) : [],
    eps_type: String(raw.eps_type ?? "confidence"),
    eps_value: wireEpsValue,
    eps_source: epsSource,
    lin_source: String(raw.lin_source ?? "stage-a-candidate"),
    lin_version: String(raw.lin_version ?? "1.0"),
    lin_theta: typeof raw.lin_theta === "string" ? raw.lin_theta : null,
    verify: String(raw.verify ?? "stage-a-governed"),
    status: "probation",
    subtask_binding: String(raw.subtask_binding),
    model_binding: String(raw.model_binding),
    input_schema: raw.input_schema ?? { type: "object" },
    created_at: Number.isFinite(raw.created_at) ? Number(raw.created_at) : Date.now() / 1000,
    parent_option_id: typeof raw.parent_option_id === "string" ? raw.parent_option_id : null,
    parent_version: typeof raw.parent_version === "string" ? raw.parent_version : null,
    origin_event_id: typeof raw.origin_event_id === "string" ? raw.origin_event_id : null,
  };
}

function normalizeModelRow(
  raw: Record<string, unknown>,
  evidenceMeta: Record<string, unknown>,
  governanceFactId: string,
): ModelRow {
  const existingJ = Array.isArray(raw.j_records) ? raw.j_records.map(String) : [];
  const existingEvidence = isRecord(raw.evidence_spec) ? raw.evidence_spec : {};
  const calibration = projectModelCalibration(raw);
  const calibrationHistory =
    calibration.observed && Array.isArray(raw.calibration_history) && raw.calibration_history.length > 0
      ? raw.calibration_history
      : [
          {
            observed: false,
            achievable_probability: null,
            prediction_error: null,
            eps_value: calibration.eps_value,
          },
        ];
  // Legacy schema/06_models.cozo has non-nullable Float columns that cannot be silently altered.
  // Authoritative 0.6.0 null/uncalibrated semantics live in evidence_spec.calibration,
  // calibration_history, cost_model, and projectModelCalibration(); unknowns never become measurements.
  const wireAchievable = calibration.observed && calibration.achievable_probability !== null
    ? calibration.achievable_probability
    : 0;
  const wirePredictionError = calibration.observed && calibration.prediction_error !== null
    ? calibration.prediction_error
    : 0;
  const wireEpsValue = calibration.eps_value !== null ? calibration.eps_value : 0.5;

  return {
    model_id: String(raw.model_id),
    option_id: String(raw.option_id),
    claim: String(raw.claim ?? "uncalibrated"),
    layer: String(raw.layer ?? "model"),
    achievable_probability: wireAchievable,
    calibration_history: calibrationHistory,
    prediction_error: wirePredictionError,
    cost_model: calibration.cost_model,
    theta_version: String(raw.theta_version ?? "1.0"),
    estimated_initiation_region: String(raw.estimated_initiation_region ?? ""),
    eps_type: String(raw.eps_type ?? "confidence"),
    eps_value: wireEpsValue,
    eps_source: calibration.eps_source,
    status: "probation",
    j_records: [...new Set([...existingJ, governanceFactId])],
    lin_source: String(raw.lin_source ?? "stage-a-candidate"),
    lin_version: String(raw.lin_version ?? "1.0"),
    lin_theta: typeof raw.lin_theta === "string" ? raw.lin_theta : null,
    lin_actor: String(raw.lin_actor ?? "stage-a-lifecycle"),
    verify: String(raw.verify ?? "stage-a-governed"),
    reasoning_spec: raw.reasoning_spec ?? null,
    evidence_spec: {
      ...existingEvidence,
      ...evidenceMeta,
      calibration: {
        compat_version: LEGACY_MODEL_UNKNOWN_COMPAT_VERSION,
        status: calibration.status,
        observed: calibration.observed,
        achievable_probability: calibration.achievable_probability,
        prediction_error: calibration.prediction_error,
        eps_value: calibration.eps_value,
        eps_source: calibration.eps_source,
        legacy_float_wire_only: !calibration.observed,
      },
    },
    evaluation_spec: raw.evaluation_spec ?? null,
  };
}

export function deriveCandidateTaskFamily(taskSignature: unknown): string | null {
  if (!isRecord(taskSignature)) return null;
  if (isNonEmptyString(taskSignature.task_family)) return taskSignature.task_family;
  if (isRecord(taskSignature.applicable_scope) && isNonEmptyString(taskSignature.applicable_scope.domain)) {
    return taskSignature.applicable_scope.domain;
  }
  if (isNonEmptyString(taskSignature.goal)) return taskSignature.goal;
  return null;
}

export function deriveCandidateProcedureFamily(option: unknown): string | null {
  if (!isRecord(option)) return null;
  if (isNonEmptyString(option.procedure_family)) return option.procedure_family;
  if (isNonEmptyString(option.pi_ref)) {
    const base = option.pi_ref.split("@")[0]?.trim() ?? "";
    return base.length > 0 ? base : option.pi_ref;
  }
  return null;
}

function deterministicHostEventId(kind: string, externalId: string): string {
  return `host_event_${sha256Hex(canonicalJson({ kind, external_id: externalId }))}`;
}

export function standingPolicyExternalId(policyId: string, policyVersion: string): string {
  return `standing_policy://${policyId}@${policyVersion}`;
}

export function standingPolicyRevokeExternalId(policyId: string, policyVersion: string): string {
  return `standing_policy_revoke://${policyId}@${policyVersion}`;
}

export async function recordStandingMandatePolicy(input: {
  policy: StandingMandatePolicy;
  plan_run_id?: string;
  created_at?: number;
}): Promise<{ gate: "pass" | "blocked"; host_event_id: string; external_id: string; reused: boolean; reason?: string }> {
  const valid = validateProceduralStandingPolicy(input.policy);
  if (!valid.ok) {
    return {
      gate: "blocked",
      host_event_id: "",
      external_id: "",
      reused: false,
      reason: `invalid standing mandate policy: ${valid.errors.join("; ")}`,
    };
  }
  const externalId = standingPolicyExternalId(input.policy.policy_id, input.policy.policy_version);
  const hostEventId = deterministicHostEventId("standing_policy", externalId);
  const client = getMemoryClient();
  const existingRows = rowsToObjects<HostEventRow>(await client.listHostEventsByExternalId(externalId));
  if (existingRows.length > 0) {
    const existingPayload = isRecord(existingRows[0]!.payload_json) ? existingRows[0]!.payload_json.policy : null;
    if (canonicalJson(existingPayload) !== canonicalJson(input.policy)) {
      return {
        gate: "blocked",
        host_event_id: existingRows[0]!.host_event_id,
        external_id: externalId,
        reused: false,
        reason: `standing policy ${externalId} already exists with different immutable fields`,
      };
    }
    return { gate: "pass", host_event_id: existingRows[0]!.host_event_id, external_id: externalId, reused: true };
  }
  await client.putHostEvent({
    host_event_id: hostEventId,
    plan_run_id: input.plan_run_id ?? "host_standing_policy",
    event_type: "standing_policy",
    external_id: externalId,
    payload_json: {
      kind: "stage_a_standing_policy",
      policy: input.policy,
    },
    created_at: input.created_at ?? Date.now() / 1000,
  });
  return { gate: "pass", host_event_id: hostEventId, external_id: externalId, reused: false };
}

export async function revokeStandingMandatePolicy(input: {
  policy_id: string;
  policy_version: string;
  actor_ref: string;
  revoked_at?: number;
  reason?: string;
  plan_run_id?: string;
}): Promise<{ gate: "pass" | "blocked"; host_event_id: string; external_id: string; reused: boolean; reason?: string }> {
  if (
    !isNonEmptyString(input.policy_id) ||
    !isNonEmptyString(input.policy_version) ||
    !isNonEmptyString(input.actor_ref)
  ) {
    return {
      gate: "blocked",
      host_event_id: "",
      external_id: "",
      reused: false,
      reason: "policy_id, policy_version, and actor_ref are required",
    };
  }
  if (!/^(operator|host):\/\/\S+$/i.test(input.actor_ref)) {
    return {
      gate: "blocked",
      host_event_id: "",
      external_id: "",
      reused: false,
      reason: "standing policy revocation requires an operator:// or host:// safety actor_ref",
    };
  }
  const externalId = standingPolicyRevokeExternalId(input.policy_id, input.policy_version);
  const hostEventId = deterministicHostEventId("standing_policy_revoke", externalId);
  const client = getMemoryClient();
  const existing = rowsToObjects<HostEventRow>(await client.listHostEventsByExternalId(externalId));
  if (existing.length > 0) {
    return { gate: "pass", host_event_id: existing[0]!.host_event_id, external_id: externalId, reused: true };
  }
  const revokedAt = input.revoked_at ?? Date.now() / 1000;
  await client.putHostEvent({
    host_event_id: hostEventId,
    plan_run_id: input.plan_run_id ?? "host_standing_policy",
    event_type: "standing_policy_revoke",
    external_id: externalId,
    payload_json: {
      kind: "stage_a_standing_policy_revoke",
      policy_id: input.policy_id,
      policy_version: input.policy_version,
      actor_ref: input.actor_ref,
      revoked_at: revokedAt,
      reason: input.reason ?? "standing mandate revoked",
    },
    created_at: revokedAt,
  });
  return { gate: "pass", host_event_id: hostEventId, external_id: externalId, reused: false };
}

export async function recordHostApprovalEvidence(input: {
  evidence: ApprovalEvidence;
  plan_run_id?: string;
  created_at?: number;
}): Promise<{ gate: "pass" | "blocked"; host_event_id: string; evidence_ref: string; reused: boolean; reason?: string }> {
  const valid = validateProceduralApprovalEvidence(input.evidence);
  if (!valid.ok) {
    return {
      gate: "blocked",
      host_event_id: "",
      evidence_ref: input.evidence?.evidence_ref ?? "",
      reused: false,
      reason: `invalid host approval evidence: ${valid.errors.join("; ")}`,
    };
  }
  const hostEventId = deterministicHostEventId("approval_evidence", input.evidence.evidence_ref);
  const client = getMemoryClient();
  const existingRows = rowsToObjects<HostEventRow>(
    await client.listHostEventsByExternalId(input.evidence.evidence_ref),
  );
  if (existingRows.length > 0) {
    const existingPayload = isRecord(existingRows[0]!.payload_json)
      ? (existingRows[0]!.payload_json.evidence ?? existingRows[0]!.payload_json)
      : null;
    if (canonicalJson(existingPayload) !== canonicalJson(input.evidence)) {
      return {
        gate: "blocked",
        host_event_id: existingRows[0]!.host_event_id,
        evidence_ref: input.evidence.evidence_ref,
        reused: false,
        reason: `evidence_ref ${input.evidence.evidence_ref} is already bound to a different host approval payload`,
      };
    }
    return {
      gate: "pass",
      host_event_id: existingRows[0]!.host_event_id,
      evidence_ref: input.evidence.evidence_ref,
      reused: true,
    };
  }
  await client.putHostEvent({
    host_event_id: hostEventId,
    plan_run_id: input.plan_run_id ?? "host_approval",
    event_type: "approval",
    external_id: input.evidence.evidence_ref,
    payload_json: {
      kind: "stage_a_approval_evidence",
      evidence: input.evidence,
    },
    created_at: input.created_at ?? Date.now() / 1000,
  });
  return { gate: "pass", host_event_id: hostEventId, evidence_ref: input.evidence.evidence_ref, reused: false };
}

async function resolvePersistedHostApproval(
  approvalRef: string,
): Promise<
  | { ok: true; hostEvent: HostEventRow; evidence: ApprovalEvidence; standingPolicy: StandingMandatePolicy | null }
  | { ok: false; reason: string }
> {
  if (!isNonEmptyString(approvalRef) || !/^host_event:\/\/\S+$/i.test(approvalRef)) {
    return {
      ok: false,
      reason: `approval_ref must be a resolvable host_event:// reference; arbitrary strings or prompt/LLM claims confer no authority (${String(approvalRef)})`,
    };
  }
  const client = getMemoryClient();
  const matches = rowsToObjects<HostEventRow>(await client.listHostEventsByExternalId(approvalRef));
  if (matches.length === 0) {
    return { ok: false, reason: `nonexistent host approval evidence: ${approvalRef}` };
  }
  const distinctPayloads = new Set(matches.map((m) => canonicalJson(m.payload_json)));
  if (distinctPayloads.size > 1) {
    return { ok: false, reason: `conflicting host_event rows found for ${approvalRef}` };
  }
  const hostEvent = matches[0]!;
  if (hostEvent.event_type !== "approval") {
    return {
      ok: false,
      reason: `host_event ${approvalRef} has non-approval event_type=${hostEvent.event_type}`,
    };
  }
  if (!isRecord(hostEvent.payload_json)) {
    return { ok: false, reason: `host_event ${approvalRef} payload must be a structured approval object` };
  }
  if (
    hostEvent.payload_json.prompt_only === true ||
    hostEvent.payload_json.prompt_response_only === true ||
    hostEvent.payload_json.generated_by === "llm" ||
    hostEvent.payload_json.source === "llm" ||
    hostEvent.payload_json.source === "prompt"
  ) {
    return {
      ok: false,
      reason: `host_event ${approvalRef} originates from prompt or LLM output and confers no authority`,
    };
  }
  const rawEvidence =
    hostEvent.payload_json.kind === "stage_a_approval_evidence"
      ? hostEvent.payload_json.evidence
      : hostEvent.payload_json;
  const evCheck = validateProceduralApprovalEvidence(rawEvidence);
  if (!evCheck.ok) {
    return { ok: false, reason: `invalid host approval evidence (${approvalRef}): ${evCheck.errors.join("; ")}` };
  }
  const evidence = rawEvidence as ApprovalEvidence;
  if (evidence.evidence_ref !== approvalRef) {
    return {
      ok: false,
      reason: `host_event external_id (${approvalRef}) does not match evidence.evidence_ref (${evidence.evidence_ref})`,
    };
  }

  let standingPolicy: StandingMandatePolicy | null = null;
  if (evidence.approval_kind === "policy_auto") {
    const polExtId = standingPolicyExternalId(evidence.policy_id!, evidence.policy_version!);
    const revExtId = standingPolicyRevokeExternalId(evidence.policy_id!, evidence.policy_version!);
    const [polRows, revRows] = await Promise.all([
      client.listHostEventsByExternalId(polExtId),
      client.listHostEventsByExternalId(revExtId),
    ]);
    const policyEvents = rowsToObjects<HostEventRow>(polRows).filter(
      (row) => row.event_type === "standing_policy",
    );
    const revokeEvents = rowsToObjects<HostEventRow>(revRows).filter(
      (row) => row.event_type === "standing_policy_revoke",
    );
    if (policyEvents.length === 0) {
      return {
        ok: false,
        reason: `standing mandate policy not found in host_event: ${polExtId}`,
      };
    }
    const distinctPols = new Set(policyEvents.map((p) => canonicalJson(p.payload_json)));
    if (distinctPols.size > 1) {
      return { ok: false, reason: `conflicting standing policy records for ${polExtId}` };
    }
    const rawPolPayload = policyEvents[0]!.payload_json;
    const rawPolicy = isRecord(rawPolPayload) && rawPolPayload.kind === "stage_a_standing_policy"
      ? rawPolPayload.policy
      : rawPolPayload;
    const polCheck = validateProceduralStandingPolicy(rawPolicy);
    if (!polCheck.ok) {
      return { ok: false, reason: `invalid standing mandate (${polExtId}): ${polCheck.errors.join("; ")}` };
    }
    standingPolicy = { ...(rawPolicy as StandingMandatePolicy) };
    if (revokeEvents.length > 0 && standingPolicy.revoked_at === null) {
      const revPayload = isRecord(revokeEvents[0]!.payload_json) ? revokeEvents[0]!.payload_json : {};
      standingPolicy.revoked_at =
        typeof revPayload.revoked_at === "number" && Number.isFinite(revPayload.revoked_at)
          ? revPayload.revoked_at
          : revokeEvents[0]!.created_at;
    }
  }

  return { ok: true, hostEvent, evidence, standingPolicy };
}

function extractCandidateContextAndScope(candidate: ProceduralCandidateRow):
  | {
      ok: true;
      namespace: string;
      principal_id: string | null;
      personal: boolean;
      consent: "not_required" | "required" | "granted" | "denied";
      task_signature: Record<string, unknown>;
      task_family: string;
      procedure_family: string;
      candidate_version: string;
      conflict_refs: string[];
      has_material_changes: boolean;
      declared_effects: string[] | null;
      requested_budget: AuthorityBudget | null;
    }
  | { ok: false; reason: string } {
  if (!isRecord(candidate.proposed_subtask) || !isRecord(candidate.proposed_option) || !isRecord(candidate.proposed_model)) {
    return { ok: false, reason: "candidate lacks a complete subtask + Option + Model bundle" };
  }
  if (!isRecord(candidate.proposed_subtask.context)) {
    return { ok: false, reason: "missing required candidate proposed_subtask.context" };
  }
  const ctx = candidate.proposed_subtask.context;
  if (!isNonEmptyString(ctx.namespace)) {
    return { ok: false, reason: "missing required candidate proposed_subtask.context.namespace" };
  }
  if (!("principal_id" in ctx) || (ctx.principal_id !== null && !isNonEmptyString(ctx.principal_id))) {
    return {
      ok: false,
      reason: "missing or invalid required candidate proposed_subtask.context.principal_id (must be explicit string or null)",
    };
  }
  const personal = ctx.personal === true;
  const rawConsent = ctx.consent;
  const consent: "not_required" | "required" | "granted" | "denied" =
    rawConsent === "not_required" || rawConsent === "required" || rawConsent === "granted" || rawConsent === "denied"
      ? rawConsent
      : personal
        ? "required"
        : "not_required";
  if (personal && (consent !== "granted" || !isNonEmptyString(ctx.principal_id))) {
    return { ok: false, reason: "missing_personal_consent: personal candidate requires consent=\"granted\" and non-null principal_id" };
  }

  if (!isRecord(candidate.task_signature) || !isNonEmptyString(candidate.task_signature.goal)) {
    return { ok: false, reason: "missing or invalid candidate task_signature.goal" };
  }
  const taskFamily = deriveCandidateTaskFamily(candidate.task_signature);
  if (!taskFamily) {
    return { ok: false, reason: "cannot derive task_family from candidate task_signature" };
  }
  const procedureFamily = deriveCandidateProcedureFamily(candidate.proposed_option);
  if (!procedureFamily) {
    return { ok: false, reason: "cannot derive procedure_family from candidate proposed_option" };
  }
  const candidateVersion = isNonEmptyString(candidate.proposed_option.lin_version)
    ? candidate.proposed_option.lin_version
    : null;
  if (!candidateVersion) {
    return { ok: false, reason: "missing required proposed_option.lin_version" };
  }

  const modelSpec = isRecord(candidate.proposed_model.evidence_spec) ? candidate.proposed_model.evidence_spec : {};
  const ctxConflicts = Array.isArray(ctx.conflict_refs) ? ctx.conflict_refs.filter(isNonEmptyString) : [];
  const specConflicts = Array.isArray(modelSpec.conflict_refs) ? modelSpec.conflict_refs.filter(isNonEmptyString) : [];
  const conflictRefs = [...new Set([...ctxConflicts, ...specConflicts])];
  const hasMaterialChanges =
    modelSpec.requires_reevaluation === true ||
    (Array.isArray(modelSpec.material_changes) && modelSpec.material_changes.length > 0);

  let declaredEffects: string[] | null = null;
  if (
    isRecord(candidate.task_signature.applicable_scope) &&
    Array.isArray(candidate.task_signature.applicable_scope.allowed_effects)
  ) {
    const rawEff = candidate.task_signature.applicable_scope.allowed_effects;
    if (!rawEff.every(isNonEmptyString) || rawEff.length === 0) {
      return { ok: false, reason: "task_signature.applicable_scope.allowed_effects must be a non-empty string array" };
    }
    declaredEffects = [...rawEff];
  } else if (Array.isArray(modelSpec.declared_effects) && modelSpec.declared_effects.every(isNonEmptyString) && modelSpec.declared_effects.length > 0) {
    declaredEffects = [...modelSpec.declared_effects];
  } else if (
    isRecord(candidate.proposed_option.beta_success) &&
    Array.isArray(candidate.proposed_option.beta_success.declared_effects) &&
    candidate.proposed_option.beta_success.declared_effects.every(isNonEmptyString) &&
    candidate.proposed_option.beta_success.declared_effects.length > 0
  ) {
    declaredEffects = [...candidate.proposed_option.beta_success.declared_effects];
  } else if (candidate.candidate_kind === "concrete_option") {
    return {
      ok: false,
      reason: "concrete_option candidate requires task_signature.applicable_scope.allowed_effects",
    };
  }

  let requestedBudget: AuthorityBudget | null = null;
  const rawReqBudget = isRecord(ctx.budget)
    ? ctx.budget
    : isRecord(candidate.proposed_model.evaluation_spec) && isRecord(candidate.proposed_model.evaluation_spec.budget)
      ? candidate.proposed_model.evaluation_spec.budget
      : null;
  if (rawReqBudget) {
    if (
      !isNonEmptyString(rawReqBudget.unit) ||
      typeof rawReqBudget.limit !== "number" ||
      !Number.isFinite(rawReqBudget.limit) ||
      rawReqBudget.limit <= 0
    ) {
      return { ok: false, reason: "candidate requested budget must have non-empty unit and positive finite limit" };
    }
    requestedBudget = { unit: rawReqBudget.unit, limit: rawReqBudget.limit };
  }

  return {
    ok: true,
    namespace: ctx.namespace,
    principal_id: ctx.principal_id,
    personal,
    consent,
    task_signature: candidate.task_signature,
    task_family: taskFamily,
    procedure_family: procedureFamily,
    candidate_version: candidateVersion,
    conflict_refs: conflictRefs,
    has_material_changes: hasMaterialChanges,
    declared_effects: declaredEffects,
    requested_budget: requestedBudget,
  };
}

function extractMandateBudgetForAuthority(
  mandateBudget: Record<string, unknown>,
  expectedUnit: string,
): AuthorityBudget | null {
  if (
    isNonEmptyString(mandateBudget.unit) &&
    mandateBudget.unit === expectedUnit &&
    typeof mandateBudget.limit === "number" &&
    Number.isFinite(mandateBudget.limit) &&
    mandateBudget.limit > 0
  ) {
    return { unit: mandateBudget.unit, limit: mandateBudget.limit };
  }
  const unitKeyMap: Record<string, string> = {
    steps: "max_steps",
    tokens: "max_tokens",
    cost: "max_cost",
  };
  const mappedKey = unitKeyMap[expectedUnit];
  const rawVal = mappedKey ? mandateBudget[mappedKey] : mandateBudget[expectedUnit];
  if (typeof rawVal === "number" && Number.isFinite(rawVal) && rawVal > 0) {
    return { unit: expectedUnit, limit: rawVal };
  }
  return null;
}

async function isConcreteCandidateNewExecutableCode(
  candidate: ProceduralCandidateRow,
  targetPackageHash: string,
): Promise<{ isNewExecutableCode: boolean; hasParentMaterialChange: boolean }> {
  if (candidate.candidate_kind !== "concrete_option" || !isRecord(candidate.proposed_option)) {
    return { isNewExecutableCode: false, hasParentMaterialChange: false };
  }
  const client = getMemoryClient();
  const [options, models] = await Promise.all([client.listOptions(), client.listModels()]);
  const modelMap = new Map<string, ModelRow>(models.map((m) => [m.model_id, m]));
  const piType = String(candidate.proposed_option.pi_type ?? "");
  const piRef = String(candidate.proposed_option.pi_ref ?? "");

  let hasParentMaterialChange = false;
  if (isNonEmptyString(candidate.proposed_option.parent_option_id)) {
    const parentOpt = options.find((o) => o.option_id === candidate.proposed_option.parent_option_id);
    const parentModel = parentOpt ? modelMap.get(parentOpt.model_binding) : undefined;
    const parentSpec = parentModel && isRecord(parentModel.evidence_spec) ? parentModel.evidence_spec : {};
    if (!parentOpt || parentSpec.package_hash !== targetPackageHash) {
      hasParentMaterialChange = true;
    }
  }

  const hasTrustedSettledImplementation = options.some((opt) => {
    if (isBuiltinExecutionChannel(opt)) return false;
    if (opt.status !== "settled") return false;
    if (opt.pi_type !== piType || opt.pi_ref !== piRef) return false;
    const m = modelMap.get(opt.model_binding);
    if (!m || m.status !== "settled" || m.option_id !== opt.option_id) return false;
    const spec = isRecord(m.evidence_spec) ? m.evidence_spec : {};
    return spec.package_hash === targetPackageHash;
  });

  return {
    isNewExecutableCode: !hasTrustedSettledImplementation || hasParentMaterialChange,
    hasParentMaterialChange,
  };
}

export interface IdentifyProceduralCandidateInput {
  candidate_kind?: CandidateKind;
  source_kind: CandidateSourceKind;
  source_ref: string;
  task_signature: unknown;
  proposed_subtask: unknown;
  proposed_option: unknown;
  proposed_model: unknown;
  package_ref: string;
  evidence_mode: EvidenceMode;
  idempotency_key: string;
  namespace?: string;
  principal_id?: string | null;
  declarative_only?: boolean;
}

export async function identifyProceduralCandidate(
  input: IdentifyProceduralCandidateInput,
): Promise<{ gate: "pass" | "blocked"; candidate_id: string; reused: boolean; reason?: string }> {
  if (input.declarative_only) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      reason: "declarative-only candidates must proceed through S6/nu-gate, not procedural_candidates",
    };
  }
  if (!isNonEmptyString(input.idempotency_key)) {
    return { gate: "blocked", candidate_id: "", reused: false, reason: "idempotency_key is required" };
  }
  if (input.task_signature === null || input.task_signature === undefined) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      reason: "need_more_evidence: task_signature is null and cannot be guessed",
    };
  }
  if (isRecord(input.proposed_option)) {
    if (isBuiltinExecutionChannel(input.proposed_option)) {
      return {
        gate: "blocked",
        candidate_id: "",
        reused: false,
        reason: "built-in execution channels are perpetual-probation placeholders and cannot enter procedural_candidates",
      };
    }
    if (input.proposed_option.option_type !== undefined && input.proposed_option.option_type !== "atomic") {
      return {
        gate: "blocked",
        candidate_id: "",
        reused: false,
        reason: `reserved non-atomic option_type is forbidden in Stage A (got ${String(input.proposed_option.option_type)})`,
      };
    }
    if (input.proposed_option.template_id !== undefined && input.proposed_option.template_id !== null) {
      return {
        gate: "blocked",
        candidate_id: "",
        reused: false,
        reason: "plan_templates / template_id is reserved and must be null in Stage A",
      };
    }
    if (!isNonEmptyString(input.proposed_option.pi_ref)) {
      return {
        gate: "blocked",
        candidate_id: "",
        reused: false,
        reason: "proposed_option.pi_ref is required",
      };
    }
  }

  const subtaskContext =
    isRecord(input.proposed_subtask) && isRecord(input.proposed_subtask.context)
      ? input.proposed_subtask.context
      : {};
  if (input.namespace !== undefined && !isNonEmptyString(input.namespace)) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      reason: "input.namespace must be a non-empty string when provided",
    };
  }
  const ctxNamespace = isNonEmptyString(subtaskContext.namespace) ? subtaskContext.namespace : null;
  if (isNonEmptyString(input.namespace) && ctxNamespace !== null && input.namespace !== ctxNamespace) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      reason: `namespace mismatch between identify input (${input.namespace}) and proposed_subtask.context.namespace (${ctxNamespace})`,
    };
  }
  const namespace = isNonEmptyString(input.namespace) ? input.namespace : ctxNamespace;
  if (!namespace) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      reason: "missing required namespace (provide input.namespace or proposed_subtask.context.namespace)",
    };
  }
  if (
    input.principal_id !== undefined &&
    input.principal_id !== null &&
    !isNonEmptyString(input.principal_id)
  ) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      reason: "input.principal_id must be a non-empty string or null when provided",
    };
  }
  const hasCtxPrincipal = "principal_id" in subtaskContext;
  if (
    hasCtxPrincipal &&
    subtaskContext.principal_id !== null &&
    !isNonEmptyString(subtaskContext.principal_id)
  ) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      reason: "proposed_subtask.context.principal_id must be a non-empty string or null",
    };
  }
  if (
    input.principal_id !== undefined &&
    hasCtxPrincipal &&
    input.principal_id !== subtaskContext.principal_id
  ) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      reason: `principal_id mismatch between identify input (${String(input.principal_id)}) and proposed_subtask.context.principal_id (${String(subtaskContext.principal_id)})`,
    };
  }
  const principalId =
    input.principal_id !== undefined
      ? input.principal_id
      : typeof subtaskContext.principal_id === "string"
        ? subtaskContext.principal_id
        : null;
  if (
    subtaskContext.personal === true &&
    (subtaskContext.consent !== "granted" || !isNonEmptyString(principalId))
  ) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      reason: "missing_personal_consent: personal observation/candidate requires consent=\"granted\" and non-null principal_id",
    };
  }
  const candidateId = deriveCandidateId({
    namespace,
    principal_id: principalId,
    idempotency_key: input.idempotency_key,
  });

  const now = Date.now() / 1000;
  const candidateKind: CandidateKind = input.candidate_kind ?? "concrete_option";
  const rawValidationRow: ProceduralCandidateRow = {
    candidate_id: candidateId,
    candidate_kind: candidateKind,
    source_kind: input.source_kind,
    source_ref: input.source_ref,
    task_signature: input.task_signature,
    proposed_subtask: input.proposed_subtask as SubtaskRow | Record<string, unknown>,
    proposed_option: input.proposed_option as OptionInput | Record<string, unknown>,
    proposed_model: input.proposed_model as ModelRow | Record<string, unknown>,
    package_ref: input.package_ref,
    package_hash: null,
    approval_ref: null,
    status: "proposed",
    evidence_mode: input.evidence_mode,
    idempotency_key: input.idempotency_key,
    created_at: now,
    updated_at: now,
  };

  const validation = validateInitialCandidateRow(rawValidationRow);
  if (!validation.ok) {
    return { gate: "blocked", candidate_id: candidateId, reused: false, reason: validation.errors.join("; ") };
  }

  const row: ProceduralCandidateRow = {
    ...rawValidationRow,
    proposed_option: sanitizeProposedOptionForCandidate(input.proposed_option),
    proposed_model: sanitizeProposedModelForCandidate(input.proposed_model),
  };

  const client = getMemoryClient();
  const existing = oneRow<ProceduralCandidateRow>(
    await client.getProceduralCandidateById(candidateId),
  );
  if (existing) {
    const existingOptId = isRecord(existing.proposed_option) ? existing.proposed_option.option_id : undefined;
    const incomingOptId = isRecord(input.proposed_option) ? input.proposed_option.option_id : undefined;
    const existingModelId = isRecord(existing.proposed_model) ? existing.proposed_model.model_id : undefined;
    const incomingModelId = isRecord(input.proposed_model) ? input.proposed_model.model_id : undefined;
    const existingSubtaskId = isRecord(existing.proposed_subtask) ? existing.proposed_subtask.subtask_id : undefined;
    const incomingSubtaskId = isRecord(input.proposed_subtask) ? input.proposed_subtask.subtask_id : undefined;
    if (
      existing.candidate_id !== candidateId ||
      existing.candidate_kind !== candidateKind ||
      existing.source_kind !== input.source_kind ||
      existing.source_ref !== input.source_ref ||
      existing.package_ref !== input.package_ref ||
      existing.evidence_mode !== input.evidence_mode ||
      existingOptId !== incomingOptId ||
      existingModelId !== incomingModelId ||
      existingSubtaskId !== incomingSubtaskId ||
      canonicalJson(existing.task_signature) !== canonicalJson(input.task_signature)
    ) {
      return {
        gate: "blocked",
        candidate_id: candidateId,
        reused: false,
        reason: "idempotency_key is already bound to a different procedural candidate payload",
      };
    }
    return { gate: "pass", candidate_id: existing.candidate_id, reused: true };
  }

  await client.putProceduralCandidate(row);
  return { gate: "pass", candidate_id: candidateId, reused: false };
}

export interface ApproveProceduralCandidateInput {
  candidate_id: string;
  actor: string;
  approval_ref: string;
  evaluated_at?: number;
  package_files?: readonly PackageFileEntry[];
  policy_package?: TrajectoryPolicyPackage;
  prompt_response_only?: boolean;
  dismissed?: boolean;
  rejected?: boolean;
}

export async function approveProceduralCandidate(
  input: ApproveProceduralCandidateInput,
): Promise<{
  gate: "pass" | "blocked";
  candidate_id: string;
  reused?: boolean;
  approval_event_id?: string;
  approval_kind?: ApprovalKind;
  policy_id?: string | null;
  policy_version?: string | null;
  reason?: string;
}> {
  if (input.prompt_response_only) {
    return {
      gate: "blocked",
      candidate_id: input.candidate_id,
      reason: "prompt-only response cannot approve a procedural candidate; explicit host approval is required",
    };
  }
  if (input.dismissed || input.rejected) {
    return {
      gate: "blocked",
      candidate_id: input.candidate_id,
      reason: "prompt dismissal or rejection cannot approve a procedural candidate",
    };
  }
  if (!isNonEmptyString(input.candidate_id) || !isNonEmptyString(input.actor) || !isNonEmptyString(input.approval_ref)) {
    return {
      gate: "blocked",
      candidate_id: input.candidate_id ?? "",
      reason: "candidate_id, actor, and approval_ref are required",
    };
  }

  const client = getMemoryClient();
  const candidate = oneRow<ProceduralCandidateRow>(
    await client.getProceduralCandidateById(input.candidate_id),
  );
  if (!candidate) {
    return { gate: "blocked", candidate_id: input.candidate_id, reason: `candidate not found: ${input.candidate_id}` };
  }
  if (isRecord(candidate.proposed_option) && isBuiltinExecutionChannel(candidate.proposed_option)) {
    return { gate: "blocked", candidate_id: input.candidate_id, reason: "built-in channels cannot be approved as capabilities" };
  }

  const scopeCheck = extractCandidateContextAndScope(candidate);
  if (!scopeCheck.ok) {
    return { gate: "blocked", candidate_id: candidate.candidate_id, reason: scopeCheck.reason };
  }

  const resolved = await resolvePersistedHostApproval(input.approval_ref);
  if (!resolved.ok) {
    return { gate: "blocked", candidate_id: candidate.candidate_id, reason: resolved.reason };
  }

  // Compute immutable package_hash when package contents/policy are available at approval time
  let knownPackageHash: string | null = isNonEmptyString(candidate.package_hash) ? candidate.package_hash : null;
  let declaredEffects = scopeCheck.declared_effects;
  if (candidate.candidate_kind === "concrete_option") {
    const files = input.package_files ?? readLocalPackageFiles(candidate.package_ref);
    if (files && files.length > 0) {
      try {
        knownPackageHash = computeSkillPackageHash(files);
      } catch (error) {
        return {
          gate: "blocked",
          candidate_id: candidate.candidate_id,
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }
  } else if (input.policy_package) {
    const pkgValid = validateTrajectoryPolicyPackage(input.policy_package);
    if (!pkgValid.ok) {
      return {
        gate: "blocked",
        candidate_id: candidate.candidate_id,
        reason: `invalid trajectory_policy package: ${pkgValid.errors.join("; ")}`,
      };
    }
    knownPackageHash = computeNormalizedPolicyHash(input.policy_package);
    declaredEffects = [...input.policy_package.declared_effects];
  } else if (
    isRecord(candidate.proposed_model) &&
    isRecord(candidate.proposed_model.evidence_spec) &&
    isNonEmptyString(candidate.proposed_model.evidence_spec.policy_package_hash)
  ) {
    knownPackageHash = candidate.proposed_model.evidence_spec.policy_package_hash;
  }

  if (!declaredEffects || declaredEffects.length === 0) {
    if (resolved.evidence.effects.length === 0) {
      return {
        gate: "blocked",
        candidate_id: candidate.candidate_id,
        reason: "approval evidence must declare at least one bounded effect",
      };
    }
    declaredEffects = [...resolved.evidence.effects];
  }

  const targetHash = knownPackageHash ?? resolved.evidence.package_hash!;
  const codeStatus = await isConcreteCandidateNewExecutableCode(candidate, targetHash);
  const requestBudget = scopeCheck.requested_budget ?? resolved.evidence.budget;
  const evaluatedAt = input.evaluated_at ?? Date.now() / 1000;

  const authEval = evaluateProceduralAuthority({
    evidence: resolved.evidence,
    standing_policy: resolved.standingPolicy,
    evaluated_at: evaluatedAt,
    request: {
      transition: "approval_registration",
      candidate_id: candidate.candidate_id,
      candidate_version: scopeCheck.candidate_version,
      package_hash: targetHash,
      namespace: scopeCheck.namespace,
      principal_id: scopeCheck.principal_id,
      task_family: scopeCheck.task_family,
      procedure_family: scopeCheck.procedure_family,
      effects: declaredEffects,
      budget: requestBudget,
      conflict_refs: scopeCheck.conflict_refs,
      expected_actor: input.actor,
      is_new_executable_code: codeStatus.isNewExecutableCode,
      has_material_changes: scopeCheck.has_material_changes || codeStatus.hasParentMaterialChange,
      personal: scopeCheck.personal,
      consent: scopeCheck.consent,
    },
  });
  if (!authEval.ok) {
    return {
      gate: "blocked",
      candidate_id: candidate.candidate_id,
      reason: `approval authority rejected: ${authEval.discrepancies.join(", ")}`,
    };
  }

  const approvalEventId = deterministicFactId("gov_approve", {
    candidate_id: candidate.candidate_id,
    approval_ref: input.approval_ref,
  });

  if (candidate.status === "approved" || candidate.status === "registered") {
    if (candidate.approval_ref !== input.approval_ref) {
      return {
        gate: "blocked",
        candidate_id: candidate.candidate_id,
        reason: `candidate ${candidate.candidate_id} is already approved with a different approval_ref`,
      };
    }
    const existingEvent = await client.getFactById(approvalEventId);
    if (existingEvent.rows.length > 0) {
      return {
        gate: "pass",
        candidate_id: candidate.candidate_id,
        reused: true,
        approval_event_id: approvalEventId,
        approval_kind: resolved.evidence.approval_kind,
        policy_id: resolved.evidence.policy_id,
        policy_version: resolved.evidence.policy_version,
      };
    }
  } else if (candidate.status !== "proposed") {
    return {
      gate: "blocked",
      candidate_id: candidate.candidate_id,
      reason: `cannot approve candidate in status ${candidate.status}`,
    };
  }

  const updated: ProceduralCandidateRow = {
    ...candidate,
    approval_ref: input.approval_ref,
    status: candidate.status === "registered" ? "registered" : "approved",
    updated_at: Date.now() / 1000,
  };
  const approvalFact = makeGovernanceFactRow({
    id: approvalEventId,
    predicate: "governance",
    args: [
      "candidate_approve",
      candidate.candidate_id,
      input.actor,
      input.approval_ref,
      resolved.evidence.approval_kind,
      resolved.evidence.policy_id ?? "",
      resolved.evidence.policy_version ?? "",
    ],
    claim: `candidate_approve(${candidate.candidate_id}, ${input.actor}, ${input.approval_ref}, ${resolved.evidence.approval_kind})`,
    actor: input.actor,
  });
  await client.putGovernedLifecycleAtomic({ candidate: updated, facts: [approvalFact] });
  return {
    gate: "pass",
    candidate_id: candidate.candidate_id,
    reused: false,
    approval_event_id: approvalEventId,
    approval_kind: resolved.evidence.approval_kind,
    policy_id: resolved.evidence.policy_id,
    policy_version: resolved.evidence.policy_version,
  };
}

export interface TrajectoryScopeAssertion {
  namespace: string;
  principal_id: string | null;
  task_signature: unknown;
  compatible_actions?: ReadonlyArray<{
    pi_type: string;
    pi_ref: string;
    action_type?: string;
  }>;
}

export interface RegisterApprovedCandidateInput {
  candidate_id: string;
  package_hash: string;
  mandate: unknown;
  package_files?: readonly PackageFileEntry[];
  policy_package?: TrajectoryPolicyPackage;
  trajectory_scope?: TrajectoryScopeAssertion;
  source_episode_ids?: readonly string[];
  evaluated_at?: number;
  content_hash?: string | null;
  reconcile?: boolean;
  mixed_declarative_fact_id?: string | null;
}

function validateRegistrationMandate(mandate: unknown): { ok: true; mandate: MandateInput } | { ok: false; reason: string } {
  if (!isRecord(mandate)) return { ok: false, reason: "mandate object is required" };
  if (mandate.strength !== "explicit") return { ok: false, reason: "registration requires an explicit mandate" };
  if (!isNonEmptyString(mandate.policy_version) || !isNonEmptyString(mandate.source_actor)) {
    return { ok: false, reason: "mandate policy_version and source_actor are required" };
  }
  if (mandate.mode !== "enforce" && mandate.mode !== "dry-run") {
    return { ok: false, reason: "invalid mandate mode" };
  }
  if (!isRecord(mandate.scope) || !isRecord(mandate.budget)) {
    return { ok: false, reason: "mandate scope and budget are required" };
  }
  const allowedEffects = mandate.scope.allowed_effects;
  if (!Array.isArray(allowedEffects) || !allowedEffects.every((item) => isNonEmptyString(item))) {
    return { ok: false, reason: "mandate.scope.allowed_effects must be a string array" };
  }
  return { ok: true, mandate: mandate as MandateInput };
}

function verifyTrajectoryScopeMatch(input: {
  label: string;
  scope: unknown;
  expectedNamespace: string;
  expectedPrincipalId: string | null;
  expectedTaskSignature: Record<string, unknown>;
  expectedPiType: string;
  expectedPiRef: string;
  expectedActionType: string | null;
  requireCompatibleActions: boolean;
}): { ok: true } | { ok: false; reason: string } {
  if (!isRecord(input.scope)) {
    return { ok: false, reason: `${input.label} trajectory_scope must be an object` };
  }
  if (!isNonEmptyString(input.scope.namespace)) {
    return { ok: false, reason: `${input.label} trajectory_scope.namespace is required` };
  }
  if (input.scope.namespace !== input.expectedNamespace) {
    return {
      ok: false,
      reason: `${input.label} namespace (${input.scope.namespace}) does not match candidate subtask namespace (${input.expectedNamespace})`,
    };
  }
  if (
    !("principal_id" in input.scope) ||
    (input.scope.principal_id !== null && !isNonEmptyString(input.scope.principal_id))
  ) {
    return {
      ok: false,
      reason: `${input.label} trajectory_scope.principal_id is required (string or null)`,
    };
  }
  if (input.scope.principal_id !== input.expectedPrincipalId) {
    return {
      ok: false,
      reason: `${input.label} principal_id (${String(input.scope.principal_id)}) does not match candidate principal_id (${String(input.expectedPrincipalId)})`,
    };
  }
  if (!isRecord(input.scope.task_signature) || !isNonEmptyString(input.scope.task_signature.goal)) {
    return { ok: false, reason: `${input.label} trajectory_scope.task_signature with non-empty goal is required` };
  }
  if (canonicalJson(input.scope.task_signature) !== canonicalJson(input.expectedTaskSignature)) {
    return {
      ok: false,
      reason: `${input.label} task_signature does not match candidate task_signature`,
    };
  }
  if (input.requireCompatibleActions || input.scope.compatible_actions !== undefined) {
    const actions = input.scope.compatible_actions;
    if (!Array.isArray(actions) || actions.length === 0) {
      return { ok: false, reason: `${input.label} compatible_actions must be a non-empty array` };
    }
    const hasMatch = actions.some((action) => {
      if (!isRecord(action)) return false;
      if (action.pi_type !== input.expectedPiType || action.pi_ref !== input.expectedPiRef) return false;
      if (input.expectedActionType !== null) {
        return action.action_type === input.expectedActionType;
      }
      return action.action_type === undefined || isNonEmptyString(action.action_type);
    });
    if (!hasMatch) {
      return {
        ok: false,
        reason: `${input.label} compatible_actions does not match (${input.expectedPiType}:${input.expectedPiRef}${input.expectedActionType ? `:${input.expectedActionType}` : ""})`,
      };
    }
  }
  return { ok: true };
}

export async function registerApprovedCandidate(
  input: RegisterApprovedCandidateInput,
): Promise<{
  gate: "pass" | "blocked" | "reconcile_required";
  option_id?: string;
  model_id?: string;
  reused?: boolean;
  reconciled?: boolean;
  registration_event_id?: string;
  approval_kind?: ApprovalKind;
  reason?: string;
}> {
  if (!isNonEmptyString(input.candidate_id) || !isNonEmptyString(input.package_hash)) {
    return { gate: "blocked", reason: "candidate_id and package_hash are required" };
  }
  if (isNonEmptyString(input.content_hash) && input.package_hash === input.content_hash) {
    return { gate: "blocked", reason: "text content_hash cannot serve as implementation package_hash" };
  }
  const mandateCheck = validateRegistrationMandate(input.mandate);
  if (!mandateCheck.ok) return { gate: "blocked", reason: mandateCheck.reason };
  const mandate = mandateCheck.mandate;
  const allowedEffects = mandate.scope.allowed_effects as string[];

  const client = getMemoryClient();
  const candidate = oneRow<ProceduralCandidateRow>(
    await client.getProceduralCandidateById(input.candidate_id),
  );
  if (!candidate) return { gate: "blocked", reason: `candidate not found: ${input.candidate_id}` };
  if (candidate.status !== "approved" && candidate.status !== "registered") {
    return { gate: "blocked", reason: `candidate ${candidate.candidate_id} is not approved (status=${candidate.status})` };
  }
  if (!isNonEmptyString(candidate.approval_ref)) {
    return { gate: "blocked", reason: `candidate ${candidate.candidate_id} lacks approval_ref` };
  }
  if (!isRecord(candidate.proposed_subtask) || !isRecord(candidate.proposed_option) || !isRecord(candidate.proposed_model)) {
    return { gate: "blocked", reason: "candidate lacks a complete subtask + Option + Model bundle" };
  }
  if (isBuiltinExecutionChannel(candidate.proposed_option)) {
    return { gate: "blocked", reason: "built-in execution channels cannot be registered through candidate gate" };
  }
  if (
    candidate.proposed_option.option_type !== undefined &&
    candidate.proposed_option.option_type !== "atomic"
  ) {
    return { gate: "blocked", reason: `reserved non-atomic option_type is forbidden in Stage A (got ${String(candidate.proposed_option.option_type)})` };
  }
  if (
    candidate.proposed_option.template_id !== undefined &&
    candidate.proposed_option.template_id !== null
  ) {
    return { gate: "blocked", reason: "plan_templates / template_id is reserved and must be null in Stage A" };
  }
  if (!isNonEmptyString(candidate.proposed_option.pi_type) || !isNonEmptyString(candidate.proposed_option.pi_ref)) {
    return { gate: "blocked", reason: "proposed_option.pi_type and proposed_option.pi_ref are required" };
  }
  if (input.package_files !== undefined && input.policy_package !== undefined) {
    return { gate: "blocked", reason: "mixed concrete package_files and trajectory policy_package in one candidate is forbidden" };
  }

  const unknownCheck = validateCandidateUnknownSemantics(
    { option: candidate.proposed_option, model: candidate.proposed_model },
    "proposed_",
  );
  if (!unknownCheck.ok) {
    return { gate: "blocked", reason: unknownCheck.errors.join("; ") };
  }

  // Enforce complete fail-closed trajectory context and scope on ALL candidates
  const scopeCheck = extractCandidateContextAndScope(candidate);
  if (!scopeCheck.ok) {
    return { gate: "blocked", reason: scopeCheck.reason };
  }
  const subtaskCtx = candidate.proposed_subtask.context as Record<string, unknown>;
  const proposedOptionRec = candidate.proposed_option as Record<string, unknown>;
  const proposedPiType = String(proposedOptionRec.pi_type);
  const proposedPiRef = String(proposedOptionRec.pi_ref);
  const expectedActionType =
    isNonEmptyString(proposedOptionRec.action_type)
      ? proposedOptionRec.action_type
      : isNonEmptyString(subtaskCtx.action_type)
        ? subtaskCtx.action_type
        : isNonEmptyString(scopeCheck.task_signature.action_type)
          ? scopeCheck.task_signature.action_type
          : null;

  // Enforce mandate.scope alignment when scoped fields are present
  if ("option_ids" in mandate.scope) {
    if (
      !Array.isArray(mandate.scope.option_ids) ||
      !mandate.scope.option_ids.includes(String(candidate.proposed_option.option_id))
    ) {
      return {
        gate: "blocked",
        reason: `mandate.scope.option_ids does not authorize option ${String(candidate.proposed_option.option_id)}`,
      };
    }
  }
  if ("namespace" in mandate.scope && mandate.scope.namespace !== scopeCheck.namespace) {
    return {
      gate: "blocked",
      reason: `mandate.scope.namespace (${String(mandate.scope.namespace)}) does not match candidate namespace (${scopeCheck.namespace})`,
    };
  }
  if ("principal_id" in mandate.scope && mandate.scope.principal_id !== scopeCheck.principal_id) {
    return {
      gate: "blocked",
      reason: `mandate.scope.principal_id (${String(mandate.scope.principal_id)}) does not match candidate principal_id (${String(scopeCheck.principal_id)})`,
    };
  }
  if (
    "task_signature" in mandate.scope &&
    canonicalJson(mandate.scope.task_signature) !== canonicalJson(scopeCheck.task_signature)
  ) {
    return { gate: "blocked", reason: "mandate.scope.task_signature does not match candidate task_signature" };
  }
  if ("task_family" in mandate.scope && mandate.scope.task_family !== scopeCheck.task_family) {
    return { gate: "blocked", reason: "mandate.scope.task_family does not match candidate task_family" };
  }
  if ("pi_ref" in mandate.scope && mandate.scope.pi_ref !== proposedPiRef) {
    return {
      gate: "blocked",
      reason: `mandate.scope.pi_ref (${String(mandate.scope.pi_ref)}) does not match proposed_option.pi_ref (${proposedPiRef})`,
    };
  }
  if ("compatible_actions" in mandate.scope) {
    const mActCheck = verifyTrajectoryScopeMatch({
      label: "mandate.scope",
      scope: {
        namespace: scopeCheck.namespace,
        principal_id: scopeCheck.principal_id,
        task_signature: scopeCheck.task_signature,
        compatible_actions: mandate.scope.compatible_actions,
      },
      expectedNamespace: scopeCheck.namespace,
      expectedPrincipalId: scopeCheck.principal_id,
      expectedTaskSignature: scopeCheck.task_signature,
      expectedPiType: proposedPiType,
      expectedPiRef: proposedPiRef,
      expectedActionType,
      requireCompatibleActions: true,
    });
    if (!mActCheck.ok) return { gate: "blocked", reason: mActCheck.reason };
  }

  // Verify immutable package_hash & exact trajectory scope against package contents or TrajectoryPolicyPackage
  let nlBetaMeta: Record<string, unknown> | undefined;
  let declaredEffects: string[] = [];
  let policyVersion: string | null = null;
  const immutableSourceEpisodes = new Set<string>(
    (input.source_episode_ids ?? []).filter(isNonEmptyString),
  );
  if (candidate.source_kind === "trajectory" && isNonEmptyString(candidate.source_ref)) {
    immutableSourceEpisodes.add(candidate.source_ref);
  }
  const rawModelSpec = isRecord(candidate.proposed_model.evidence_spec) ? candidate.proposed_model.evidence_spec : {};
  if (Array.isArray(rawModelSpec.source_episode_ids)) {
    for (const ep of rawModelSpec.source_episode_ids) {
      if (isNonEmptyString(ep)) immutableSourceEpisodes.add(ep);
    }
  }

  if (candidate.candidate_kind === "trajectory_policy") {
    if (input.package_files !== undefined) {
      return { gate: "blocked", reason: "trajectory_policy candidate cannot accept concrete Skill package_files" };
    }
    if (!input.policy_package) {
      return { gate: "blocked", reason: "trajectory_policy registration requires policy_package for hash verification" };
    }
    const pkgValid = validateTrajectoryPolicyPackage(input.policy_package);
    if (!pkgValid.ok) {
      return { gate: "blocked", reason: `invalid trajectory_policy package: ${pkgValid.errors.join("; ")}` };
    }
    if (input.policy_package.version !== scopeCheck.candidate_version) {
      return {
        gate: "blocked",
        reason: `trajectory_policy package version (${input.policy_package.version}) does not match candidate option version (${scopeCheck.candidate_version})`,
      };
    }
    const nlScopeCheck = verifyTrajectoryScopeMatch({
      label: "trajectory_policy",
      scope: {
        ...input.policy_package.trajectory_scope,
        compatible_actions: input.policy_package.compatible_actions,
      },
      expectedNamespace: scopeCheck.namespace,
      expectedPrincipalId: scopeCheck.principal_id,
      expectedTaskSignature: scopeCheck.task_signature,
      expectedPiType: "natural_language",
      expectedPiRef: proposedPiRef,
      expectedActionType,
      requireCompatibleActions: true,
    });
    if (!nlScopeCheck.ok) {
      return { gate: "blocked", reason: nlScopeCheck.reason };
    }
    const expectedHash = computeNormalizedPolicyHash(input.policy_package);
    if (input.package_hash !== expectedHash) {
      return { gate: "blocked", reason: "trajectory_policy package_hash mismatch" };
    }
    if (
      scopeCheck.declared_effects &&
      input.policy_package.declared_effects.some((eff) => !scopeCheck.declared_effects!.includes(eff))
    ) {
      return {
        gate: "blocked",
        reason: "trajectory_policy declared_effects exceed candidate task_signature allowed_effects",
      };
    }
    const unauthorizedEffects = input.policy_package.declared_effects.filter((eff) => !allowedEffects.includes(eff));
    if (unauthorizedEffects.length > 0) {
      return {
        gate: "blocked",
        reason: `trajectory_policy declared_effects exceed mandate allowed_effects: ${unauthorizedEffects.join(", ")}`,
      };
    }
    const forbiddenNlEffect = input.policy_package.declared_effects.find((eff) =>
      /^(shell|exec|bash|tool_call|direct_tool|write_file|delete_file|system_exec)/i.test(eff),
    );
    if (input.policy_package.declared_effects.length === 0 || forbiddenNlEffect) {
      return {
        gate: "blocked",
        reason: forbiddenNlEffect
          ? `trajectory_policy cannot declare direct tool/exec effect: ${forbiddenNlEffect}`
          : "trajectory_policy must declare at least one bounded effect",
      };
    }
    for (const ep of input.policy_package.source_episode_ids) {
      if (isNonEmptyString(ep)) immutableSourceEpisodes.add(ep);
    }
    declaredEffects = [...input.policy_package.declared_effects];
    policyVersion = input.policy_package.version;
    nlBetaMeta = {
      package_hash: input.package_hash,
      policy_id: input.policy_package.policy_id,
      policy_version: input.policy_package.version,
      declared_effects: declaredEffects,
      source_episode_ids: [...immutableSourceEpisodes].sort(),
      candidate_id: candidate.candidate_id,
    };
  } else {
    if (input.policy_package !== undefined) {
      return { gate: "blocked", reason: "concrete_option candidate cannot accept trajectory policy_package" };
    }
    const concreteScopeSource =
      input.trajectory_scope ??
      subtaskCtx.trajectory_scope ??
      rawModelSpec.trajectory_scope;
    if (concreteScopeSource !== undefined) {
      const concreteScopeCheck = verifyTrajectoryScopeMatch({
        label: "concrete_option",
        scope: concreteScopeSource,
        expectedNamespace: scopeCheck.namespace,
        expectedPrincipalId: scopeCheck.principal_id,
        expectedTaskSignature: scopeCheck.task_signature,
        expectedPiType: proposedPiType,
        expectedPiRef: proposedPiRef,
        expectedActionType,
        requireCompatibleActions: false,
      });
      if (!concreteScopeCheck.ok) {
        return { gate: "blocked", reason: concreteScopeCheck.reason };
      }
    }
    const files = input.package_files ?? readLocalPackageFiles(candidate.package_ref);
    if (!files || files.length === 0) {
      return {
        gate: "blocked",
        reason: `cannot verify concrete_option package_hash: supply package_files or a valid local package_ref (${candidate.package_ref})`,
      };
    }
    let expectedHash: string;
    try {
      expectedHash = computeSkillPackageHash(files);
    } catch (error) {
      return { gate: "blocked", reason: error instanceof Error ? error.message : String(error) };
    }
    if (input.package_hash !== expectedHash) {
      return { gate: "blocked", reason: "concrete_option implementation package_hash mismatch" };
    }
    for (const file of files) {
      const rawText = Buffer.isBuffer(file.content) ? file.content.toString("utf8") : file.content;
      if (sha256Hex(rawText) === input.package_hash) {
        return { gate: "blocked", reason: "raw file content_hash cannot serve as implementation package_hash" };
      }
    }
    declaredEffects = [...(scopeCheck.declared_effects ?? [])];
    if (declaredEffects.length === 0) {
      return { gate: "blocked", reason: "concrete_option requires non-empty allowed_effects in task_signature.applicable_scope" };
    }
    const unauthorized = declaredEffects.filter((eff) => !allowedEffects.includes(eff));
    if (unauthorized.length > 0) {
      return {
        gate: "blocked",
        reason: `candidate allowed_effects exceed mandate: ${unauthorized.join(", ")}`,
      };
    }
  }

  // Enforce candidate package_hash immutability before reconciliation or replay
  if (isNonEmptyString(candidate.package_hash) && candidate.package_hash !== input.package_hash) {
    return {
      gate: "blocked",
      reason: `candidate ${candidate.candidate_id} package_hash is immutable (${candidate.package_hash}) and cannot be overwritten with ${input.package_hash}`,
    };
  }

  // Re-verify persisted host approval / standing-mandate authority against the exact verified package_hash, scope, effects, and mandate budget
  const resolvedAuth = await resolvePersistedHostApproval(candidate.approval_ref);
  if (!resolvedAuth.ok) {
    return { gate: "blocked", reason: resolvedAuth.reason };
  }
  const mandateAuthorityBudget = resolvedAuth.evidence.budget
    ? extractMandateBudgetForAuthority(mandate.budget, resolvedAuth.evidence.budget.unit)
    : null;
  const isAlreadyRegistered = candidate.status === "registered" && candidate.package_hash === input.package_hash;
  const codeStatus = isAlreadyRegistered
    ? { isNewExecutableCode: false, hasParentMaterialChange: false }
    : await isConcreteCandidateNewExecutableCode(candidate, input.package_hash);
  const regAuthEval = evaluateProceduralAuthority({
    evidence: resolvedAuth.evidence,
    standing_policy: resolvedAuth.standingPolicy,
    evaluated_at: input.evaluated_at ?? Date.now() / 1000,
    request: {
      transition: "approval_registration",
      candidate_id: candidate.candidate_id,
      candidate_version: scopeCheck.candidate_version,
      package_hash: input.package_hash,
      namespace: scopeCheck.namespace,
      principal_id: scopeCheck.principal_id,
      task_family: scopeCheck.task_family,
      procedure_family: scopeCheck.procedure_family,
      effects: declaredEffects,
      budget: mandateAuthorityBudget,
      conflict_refs: scopeCheck.conflict_refs,
      is_new_executable_code: codeStatus.isNewExecutableCode,
      has_material_changes: scopeCheck.has_material_changes || codeStatus.hasParentMaterialChange,
      personal: scopeCheck.personal,
      consent: scopeCheck.consent,
    },
  });
  if (!regAuthEval.ok) {
    return {
      gate: "blocked",
      reason: `registration authority rejected: ${regAuthEval.discrepancies.join(", ")}`,
    };
  }

  // LIFE-12: Mixed-candidate boundary — verify declarative companion did not leave partial state
  if (isNonEmptyString(input.mixed_declarative_fact_id)) {
    const declFact = await memory_get(input.mixed_declarative_fact_id);
    if (!declFact || declFact.status !== "in") {
      return {
        gate: "reconcile_required",
        reason: `mixed declarative component ${input.mixed_declarative_fact_id} is missing or not status="in"; cannot half-register procedural bundle`,
      };
    }
  }

  const subtaskRow = normalizeSubtaskRow(candidate.proposed_subtask);
  const registrationEventId = deterministicFactId("gov_register", {
    candidate_id: candidate.candidate_id,
    option_id: candidate.proposed_option.option_id,
    model_id: candidate.proposed_model.model_id,
    package_hash: input.package_hash,
  });
  const optionRow = normalizeOptionRow(candidate.proposed_option, nlBetaMeta);
  const modelRow = normalizeModelRow(
    candidate.proposed_model,
    {
      candidate_id: candidate.candidate_id,
      candidate_kind: candidate.candidate_kind,
      source_kind: candidate.source_kind,
      source_ref: candidate.source_ref,
      source_episode_ids: [...immutableSourceEpisodes].sort(),
      package_ref: candidate.package_ref,
      package_hash: input.package_hash,
      approval_ref: candidate.approval_ref,
      approval_kind: resolvedAuth.evidence.approval_kind,
      standing_policy_id: resolvedAuth.evidence.policy_id,
      standing_policy_version: resolvedAuth.evidence.policy_version,
      approved_actor_ref: resolvedAuth.evidence.actor_ref,
      approved_budget: resolvedAuth.evidence.budget,
      namespace: scopeCheck.namespace,
      principal_id: scopeCheck.principal_id,
      task_family: scopeCheck.task_family,
      procedure_family: scopeCheck.procedure_family,
      policy_version: policyVersion,
      declared_effects: declaredEffects,
    },
    registrationEventId,
  );

  // LIFE-03 / LIFE-08: Inspect existing rows for idempotent replay vs partial crash state BEFORE new-asset LIFE-14 lineage checks
  const [existingSubtaskRes, existingOptionRes, existingModelRes, existingGovRes] = await Promise.all([
    client.getSubtaskById(subtaskRow.subtask_id),
    client.getOptionById(optionRow.option_id),
    client.getModelById(modelRow.model_id),
    client.getFactById(registrationEventId),
  ]);
  const existingSubtask = oneRow<SubtaskRow>(existingSubtaskRes);
  const existingOption = oneRow<OptionRow>(existingOptionRes);
  const existingModel = oneRow<ModelRow>(existingModelRes);
  const hasGovEvent = existingGovRes.rows.length > 0;

  if (existingOption && existingOption.model_binding !== modelRow.model_id) {
    return {
      gate: "reconcile_required",
      option_id: optionRow.option_id,
      model_id: modelRow.model_id,
      reason: `existing option ${optionRow.option_id} has mismatched model_binding=${existingOption.model_binding}`,
    };
  }
  if (
    existingOption &&
    (existingOption.subtask_binding !== subtaskRow.subtask_id ||
      existingOption.pi_type !== optionRow.pi_type ||
      existingOption.pi_ref !== optionRow.pi_ref)
  ) {
    return {
      gate: "blocked",
      option_id: optionRow.option_id,
      model_id: modelRow.model_id,
      reason: `existing option ${optionRow.option_id} has mismatched subtask_binding or implementation`,
    };
  }
  if (existingModel && existingModel.option_id !== optionRow.option_id) {
    return {
      gate: "reconcile_required",
      option_id: optionRow.option_id,
      model_id: modelRow.model_id,
      reason: `existing model ${modelRow.model_id} has mismatched option_id=${existingModel.option_id}`,
    };
  }
  if (
    existingModel &&
    isRecord(existingModel.evidence_spec) &&
    isNonEmptyString(existingModel.evidence_spec.package_hash) &&
    existingModel.evidence_spec.package_hash !== input.package_hash
  ) {
    return {
      gate: "blocked",
      option_id: optionRow.option_id,
      model_id: modelRow.model_id,
      reason: `existing model ${modelRow.model_id} has immutable package_hash=${existingModel.evidence_spec.package_hash}`,
    };
  }

  const fullyRegistered =
    Boolean(existingSubtask) &&
    Boolean(existingOption) &&
    Boolean(existingModel) &&
    hasGovEvent &&
    candidate.status === "registered" &&
    candidate.package_hash === input.package_hash;
  if (fullyRegistered) {
    return {
      gate: "pass",
      option_id: optionRow.option_id,
      model_id: modelRow.model_id,
      reused: true,
      registration_event_id: registrationEventId,
      approval_kind: resolvedAuth.evidence.approval_kind,
    };
  }

  // LIFE-14: Prevent blind duplicate implementation for same (pi_type, pi_ref) across any subtask without verified parent lineage
  const allOptions = await client.listOptions();
  const compatibleImpls = allOptions.filter(
    (other) =>
      other.option_id !== optionRow.option_id &&
      !isBuiltinExecutionChannel(other) &&
      other.pi_type === optionRow.pi_type &&
      other.pi_ref === optionRow.pi_ref &&
      (other.status === "probation" || other.status === "settled"),
  );
  if (optionRow.parent_option_id !== null) {
    const parent = allOptions.find((other) => other.option_id === optionRow.parent_option_id);
    if (!parent || isBuiltinExecutionChannel(parent) || parent.status === "revoked") {
      return {
        gate: "blocked",
        reason: `invalid parent_option_id ${optionRow.parent_option_id}: parent must exist and not be built-in or revoked`,
      };
    }
    if (
      parent.pi_type !== optionRow.pi_type ||
      (candidate.candidate_kind !== "trajectory_policy" && parent.pi_ref !== optionRow.pi_ref)
    ) {
      return {
        gate: "blocked",
        reason: `parent_option_id ${optionRow.parent_option_id} does not match implementation (${optionRow.pi_type}:${optionRow.pi_ref})`,
      };
    }
    if (optionRow.parent_version !== parent.lin_version || !isNonEmptyString(optionRow.origin_event_id)) {
      return {
        gate: "blocked",
        reason: `parent lineage requires exact parent_version (${parent.lin_version}) and non-empty origin_event_id`,
      };
    }
  }
  if (compatibleImpls.length > 0) {
    const matchingParent = compatibleImpls.find((other) => other.option_id === optionRow.parent_option_id);
    if (!matchingParent) {
      return {
        gate: "blocked",
        reason: `compatible Option ${compatibleImpls[0]!.option_id} already exists for ${optionRow.pi_ref}; reuse it or provide parent_option_id, parent_version, and origin_event_id lineage`,
      };
    }
  }

  const partiallyWritten =
    Boolean(existingOption) || Boolean(existingModel) || hasGovEvent || candidate.status === "registered";
  if (partiallyWritten && !input.reconcile) {
    return {
      gate: "reconcile_required",
      option_id: optionRow.option_id,
      model_id: modelRow.model_id,
      reason: "partial Option/Model/candidate registration state detected; rerun with reconcile=true to repair deterministically",
    };
  }

  const registeredCandidate: ProceduralCandidateRow = {
    ...candidate,
    package_hash: input.package_hash,
    status: "registered",
    updated_at: Date.now() / 1000,
  };
  const registerFact = makeGovernanceFactRow({
    id: registrationEventId,
    predicate: "governance",
    args: [
      "candidate_register",
      candidate.candidate_id,
      optionRow.option_id,
      modelRow.model_id,
      input.package_hash,
      candidate.approval_ref,
      resolvedAuth.evidence.approval_kind,
      resolvedAuth.evidence.policy_id ?? "",
      resolvedAuth.evidence.policy_version ?? "",
    ],
    claim: `candidate_register(${candidate.candidate_id}, ${optionRow.option_id}, ${modelRow.model_id})`,
    actor: mandate.source_actor,
    premiseIds: input.mixed_declarative_fact_id ? [input.mixed_declarative_fact_id] : [],
  });

  await client.putGovernedLifecycleAtomic({
    subtask: existingSubtask ? undefined : subtaskRow,
    option: existingOption ?? optionRow,
    model: existingModel ?? modelRow,
    candidate: registeredCandidate,
    facts: hasGovEvent ? [] : [registerFact],
  });

  return {
    gate: "pass",
    option_id: optionRow.option_id,
    model_id: modelRow.model_id,
    reused: false,
    reconciled: partiallyWritten ? true : false,
    registration_event_id: registrationEventId,
    approval_kind: resolvedAuth.evidence.approval_kind,
  };
}

async function collectSidecarEpisodesForRef(ref: string): Promise<string[]> {
  if (!isNonEmptyString(ref)) return [];
  const client = getMemoryClient();
  const [byId, byRun, byExt, byScen] = await Promise.all([
    client.getSidecarEventById(ref),
    client.listSidecarEventsByRunId(ref),
    client.listSidecarEventsByExternalId(ref),
    client.listSidecarEventsByScenarioId(ref),
  ]);
  const rows = [
    ...rowsToObjects<SidecarEventRow>(byId),
    ...rowsToObjects<SidecarEventRow>(byRun),
    ...rowsToObjects<SidecarEventRow>(byExt),
    ...rowsToObjects<SidecarEventRow>(byScen),
  ];
  const episodes = new Set<string>();
  for (const row of rows) {
    for (const val of [row.sidecar_event_id, row.run_id, row.scenario_id, row.external_id]) {
      if (isNonEmptyString(val)) episodes.add(val);
    }
    for (const obj of [row.payload_json, row.mapping_json]) {
      if (!isRecord(obj)) continue;
      for (const k of ["episode_id", "source_episode_id", "run_id", "scenario_id"]) {
        if (isNonEmptyString(obj[k])) episodes.add(obj[k] as string);
      }
      if (Array.isArray(obj.source_episode_ids)) {
        for (const ep of obj.source_episode_ids) {
          if (isNonEmptyString(ep)) episodes.add(ep);
        }
      }
    }
  }
  return [...episodes];
}

async function deriveImmutableSourceEpisodes(
  option: OptionRow,
  model: ModelRow,
  regCandidate: ProceduralCandidateRow | undefined,
  allOptions: readonly OptionRow[],
  allModels: readonly ModelRow[],
): Promise<string[]> {
  const derived = new Set<string>();
  const addList = (val: unknown) => {
    if (!Array.isArray(val)) return;
    for (const item of val) {
      if (isNonEmptyString(item)) derived.add(item);
    }
  };
  const modelSpec = isRecord(model.evidence_spec) ? model.evidence_spec : {};
  addList(modelSpec.source_episode_ids);
  if (isNonEmptyString(modelSpec.source_ref)) derived.add(modelSpec.source_ref);

  if (isRecord(option.beta_success)) {
    addList(option.beta_success.source_episode_ids);
  }
  if (isNonEmptyString(option.origin_event_id)) {
    derived.add(option.origin_event_id);
  }

  if (regCandidate) {
    if (isNonEmptyString(regCandidate.source_ref)) {
      derived.add(regCandidate.source_ref);
    }
    if (isRecord(regCandidate.proposed_model) && isRecord(regCandidate.proposed_model.evidence_spec)) {
      addList(regCandidate.proposed_model.evidence_spec.source_episode_ids);
    }
    if (isRecord(regCandidate.task_signature)) {
      addList(regCandidate.task_signature.source_episode_ids);
    }
    if (isRecord(regCandidate.proposed_subtask) && isRecord(regCandidate.proposed_subtask.context)) {
      addList(regCandidate.proposed_subtask.context.source_episode_ids);
      if (isNonEmptyString(regCandidate.proposed_subtask.context.source_episode_id)) {
        derived.add(regCandidate.proposed_subtask.context.source_episode_id);
      }
    }
  }

  // Include ancestor option/model source episodes across lineage chain
  const optMap = new Map(allOptions.map((o) => [o.option_id, o]));
  const modMap = new Map(allModels.map((m) => [m.model_id, m]));
  const visitedParents = new Set<string>([option.option_id]);
  let cursorParentId = option.parent_option_id ?? null;
  while (isNonEmptyString(cursorParentId) && !visitedParents.has(cursorParentId)) {
    visitedParents.add(cursorParentId);
    const parentOpt = optMap.get(cursorParentId);
    if (!parentOpt) break;
    if (isRecord(parentOpt.beta_success)) addList(parentOpt.beta_success.source_episode_ids);
    if (isNonEmptyString(parentOpt.origin_event_id)) derived.add(parentOpt.origin_event_id);
    const parentMod = modMap.get(parentOpt.model_binding);
    if (parentMod && isRecord(parentMod.evidence_spec)) {
      addList(parentMod.evidence_spec.source_episode_ids);
      if (isNonEmptyString(parentMod.evidence_spec.source_ref)) derived.add(parentMod.evidence_spec.source_ref);
    }
    cursorParentId = parentOpt.parent_option_id ?? null;
  }

  const probeRefs = [...derived];
  for (const ref of probeRefs) {
    for (const sidecarEp of await collectSidecarEpisodesForRef(ref)) {
      derived.add(sidecarEp);
    }
  }
  return [...derived].sort();
}

async function verifySettlementOrReleaseAuthority(input: {
  option: OptionRow;
  model: ModelRow;
  regCandidate: ProceduralCandidateRow | undefined;
  actor: string;
  approval_ref?: string;
  evaluated_at?: number;
}): Promise<{ ok: true; approval_kind?: ApprovalKind } | { ok: false; reason: string }> {
  if (/^(llm|model|agent|assistant|planner|prompt|chat):\/\//i.test(input.actor)) {
    return { ok: false, reason: `forbidden non-authoritative actor (${input.actor}): LLM or prompt actors cannot settle or release capabilities` };
  }
  const modelSpec = isRecord(input.model.evidence_spec) ? input.model.evidence_spec : {};
  const requiresHostSettlementRef =
    input.approval_ref !== undefined ||
    /^host:\/\/\S+$/i.test(input.actor) ||
    modelSpec.approval_kind === "policy_auto";

  if (!requiresHostSettlementRef) {
    return { ok: true };
  }
  if (!isNonEmptyString(input.approval_ref)) {
    return {
      ok: false,
      reason: "settlement_release authority required: policy_auto or host-automated capability transitions require a resolvable host_event:// settlement_release approval_ref",
    };
  }
  const resolved = await resolvePersistedHostApproval(input.approval_ref);
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason };
  }

  const candidateId = isNonEmptyString(modelSpec.candidate_id)
    ? modelSpec.candidate_id
    : input.regCandidate?.candidate_id ?? "";
  const packageHash = isNonEmptyString(modelSpec.package_hash)
    ? modelSpec.package_hash
    : input.regCandidate?.package_hash ?? null;
  const namespace = isNonEmptyString(modelSpec.namespace) ? modelSpec.namespace : null;
  if (!namespace) {
    return {
      ok: false,
      reason: "missing required model evidence_spec.namespace for settlement_release authority check",
    };
  }
  const principalId =
    modelSpec.principal_id === null || isNonEmptyString(modelSpec.principal_id)
      ? modelSpec.principal_id
      : null;
  const taskFamily = isNonEmptyString(modelSpec.task_family)
    ? modelSpec.task_family
    : input.regCandidate
      ? (deriveCandidateTaskFamily(input.regCandidate.task_signature) ?? "")
      : "";
  const procedureFamily = isNonEmptyString(modelSpec.procedure_family)
    ? modelSpec.procedure_family
    : (deriveCandidateProcedureFamily(input.option as unknown as Record<string, unknown>) ?? "");
  const declaredEffects = Array.isArray(modelSpec.declared_effects)
    ? modelSpec.declared_effects.filter(isNonEmptyString)
    : [];
  const approvedBudget: AuthorityBudget | null =
    isRecord(modelSpec.approved_budget) &&
    isNonEmptyString(modelSpec.approved_budget.unit) &&
    typeof modelSpec.approved_budget.limit === "number" &&
    Number.isFinite(modelSpec.approved_budget.limit)
      ? { unit: modelSpec.approved_budget.unit, limit: modelSpec.approved_budget.limit }
      : null;
  const hasMaterialChanges =
    modelSpec.requires_reevaluation === true ||
    (Array.isArray(modelSpec.material_changes) && modelSpec.material_changes.length > 0);
  const conflictRefs = Array.isArray(modelSpec.conflict_refs)
    ? modelSpec.conflict_refs.filter(isNonEmptyString)
    : [];
  const subtaskCtx =
    input.regCandidate &&
    isRecord(input.regCandidate.proposed_subtask) &&
    isRecord(input.regCandidate.proposed_subtask.context)
      ? input.regCandidate.proposed_subtask.context
      : {};
  const personal = subtaskCtx.personal === true || modelSpec.personal === true;
  const rawConsent = subtaskCtx.consent ?? modelSpec.consent;
  const consent: "not_required" | "required" | "granted" | "denied" =
    rawConsent === "not_required" || rawConsent === "required" || rawConsent === "granted" || rawConsent === "denied"
      ? rawConsent
      : personal
        ? "required"
        : "not_required";

  const authEval = evaluateProceduralAuthority({
    evidence: resolved.evidence,
    standing_policy: resolved.standingPolicy,
    evaluated_at: input.evaluated_at ?? Date.now() / 1000,
    request: {
      transition: "settlement_release",
      candidate_id: candidateId,
      candidate_version: input.option.lin_version,
      package_hash: packageHash,
      namespace,
      principal_id: principalId,
      task_family: taskFamily,
      procedure_family: procedureFamily,
      effects: declaredEffects,
      budget: approvedBudget,
      conflict_refs: conflictRefs,
      expected_actor: input.actor,
      is_new_executable_code: false,
      has_material_changes: hasMaterialChanges,
      personal,
      consent,
    },
  });
  if (!authEval.ok) {
    return {
      ok: false,
      reason: `settlement_release authority rejected: ${authEval.discrepancies.join(", ")}`,
    };
  }
  return { ok: true, approval_kind: resolved.evidence.approval_kind };
}

export interface SettleCapabilityInput {
  option_id: string;
  learning_run: LearningRun;
  arbiter: string;
  approval_ref?: string;
  evaluated_at?: number;
  rationale?: string;
  source_episode_ids?: readonly string[];
  existing_conclusive_verdict_keys?: ReadonlySet<string>;
}

export async function settleCapability(input: SettleCapabilityInput): Promise<{
  gate: "pass" | "blocked" | "reconcile_required";
  option_id: string;
  model_id?: string;
  status?: "settled";
  reused?: boolean;
  event_id?: string;
  verdict_keys?: string[];
  reason?: string;
}> {
  if (!isNonEmptyString(input.option_id) || !isNonEmptyString(input.arbiter)) {
    return { gate: "blocked", option_id: input.option_id ?? "", reason: "option_id and arbiter are required" };
  }

  const client = getMemoryClient();
  const option = oneRow<OptionRow>(await client.getOptionById(input.option_id));
  if (!option) return { gate: "blocked", option_id: input.option_id, reason: `option not found: ${input.option_id}` };
  if (isBuiltinExecutionChannel(option)) {
    return { gate: "blocked", option_id: input.option_id, reason: "built-in execution channels cannot be settled as capabilities" };
  }
  const model = oneRow<ModelRow>(await client.getModelById(option.model_binding));
  if (!model || model.option_id !== option.option_id) {
    return { gate: "blocked", option_id: input.option_id, reason: `bound model missing or mismatched for ${input.option_id}` };
  }
  if (option.status !== "probation" && option.status !== "settled") {
    return { gate: "blocked", option_id: input.option_id, reason: `cannot settle option in status ${option.status}` };
  }
  if (model.status !== "probation" && model.status !== "settled") {
    return { gate: "blocked", option_id: input.option_id, reason: `cannot settle model in status ${model.status}` };
  }

  if (!isRecord(input.learning_run) || !isRecord(input.learning_run.candidate)) {
    return { gate: "blocked", option_id: input.option_id, reason: "valid learning_run with candidate bundle is required" };
  }
  if (input.learning_run.candidate.option?.option_id !== option.option_id) {
    return { gate: "blocked", option_id: input.option_id, reason: "LearningRun candidate option_id does not match target option_id" };
  }
  if (input.learning_run.candidate.model?.model_id !== model.model_id) {
    return { gate: "blocked", option_id: input.option_id, reason: "LearningRun candidate model_id does not match target model_id" };
  }
  if (input.learning_run.candidate_version !== option.lin_version) {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `LearningRun candidate_version (${input.learning_run.candidate_version}) does not match option version (${option.lin_version})`,
    };
  }

  const modelSpec = isRecord(model.evidence_spec) ? model.evidence_spec : {};
  let regCandidate: ProceduralCandidateRow | undefined;
  if (isNonEmptyString(modelSpec.candidate_id)) {
    if (input.learning_run.candidate_id !== modelSpec.candidate_id) {
      return {
        gate: "blocked",
        option_id: input.option_id,
        reason: `LearningRun candidate_id (${input.learning_run.candidate_id}) does not match registered candidate_id (${modelSpec.candidate_id})`,
      };
    }
    regCandidate = oneRow<ProceduralCandidateRow>(
      await client.getProceduralCandidateById(modelSpec.candidate_id),
    );
    if (!regCandidate || regCandidate.status !== "registered") {
      return {
        gate: "reconcile_required",
        option_id: input.option_id,
        reason: `registered candidate ${modelSpec.candidate_id} missing or not in status="registered"`,
      };
    }
    if (isNonEmptyString(modelSpec.package_hash) && regCandidate.package_hash !== modelSpec.package_hash) {
      return {
        gate: "reconcile_required",
        option_id: input.option_id,
        reason: `contradictory package_hash between registered candidate and model (${String(regCandidate.package_hash)} vs ${modelSpec.package_hash})`,
      };
    }
    if (isNonEmptyString(modelSpec.approval_ref) && regCandidate.approval_ref !== modelSpec.approval_ref) {
      return { gate: "reconcile_required", option_id: input.option_id, reason: "contradictory candidate approval_ref history" };
    }
  } else {
    const allCandidates = await client.listProceduralCandidates();
    regCandidate = allCandidates.find(
      (c) => isRecord(c.proposed_option) && c.proposed_option.option_id === option.option_id,
    );
  }
  if (isNonEmptyString(modelSpec.approval_ref) && input.learning_run.candidate.approval_ref !== modelSpec.approval_ref) {
    return { gate: "blocked", option_id: input.option_id, reason: "LearningRun approval_ref does not match registered model approval_ref" };
  }

  // Enforce settlement_release authority when policy_auto or settlement approval_ref is involved
  const settleAuth = await verifySettlementOrReleaseAuthority({
    option,
    model,
    regCandidate,
    actor: input.arbiter,
    approval_ref: input.approval_ref,
    evaluated_at: input.evaluated_at,
  });
  if (!settleAuth.ok) {
    return { gate: "blocked", option_id: input.option_id, reason: settleAuth.reason };
  }

  const [allOptions, allModels, allFacts, allModelEvents] = await Promise.all([
    client.listOptions(),
    client.listModels(),
    client.listAllFactRows(),
    client.listAllModelEvents(),
  ]);

  // Point 3A: Derive immutable source episodes from candidate/model/policy/sidecar lineage + optional caller exclusions
  const immutableSourceEpisodes = await deriveImmutableSourceEpisodes(
    option,
    model,
    regCandidate,
    allOptions,
    allModels,
  );
  const combinedSourceEpisodes = [
    ...new Set([
      ...immutableSourceEpisodes,
      ...(input.source_episode_ids ?? []).filter(isNonEmptyString),
    ]),
  ];

  // Structural check before STOMP lookup so missing outcome.independent_evidence_ref fails cleanly
  const preliminaryCheck = validateLearningRunForRelease(input.learning_run, {
    source_episode_ids: combinedSourceEpisodes,
    existing_conclusive_verdict_keys: input.existing_conclusive_verdict_keys,
  });
  if (!preliminaryCheck.ok) {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `invalid LearningRun for settle: ${preliminaryCheck.errors.join("; ")}`,
    };
  }

  const evidenceEventId = input.learning_run.outcome.independent_evidence_ref!;
  const settleEventId = deterministicFactId("gov_settle", {
    option_id: option.option_id,
    learning_run_id: input.learning_run.learning_run_id,
    evidence_event_id: evidenceEventId,
  });
  const conclusiveVerdictKeys = [
    ...new Set(
      input.learning_run.audits
        .filter((a) => a.status === "supporting" || a.status === "contradictory")
        .map((a) => a.verdict_key),
    ),
  ].sort();

  // Point 3C: Check historical verdict_key uniqueness across calls and RocksDB restarts without adding an audit table
  const existingSettleFact = allFacts.find((f) => String(f.id) === settleEventId);
  if (existingSettleFact) {
    const eArgs = Array.isArray(existingSettleFact.args) ? existingSettleFact.args.map(String) : [];
    const persistedCandId = eArgs[6];
    const persistedCandVer = eArgs[7];
    const persistedEvalEp = eArgs[8];
    const persistedVks = eArgs.slice(9).sort();
    if (
      (persistedCandId && persistedCandId !== input.learning_run.candidate_id) ||
      (persistedCandVer && persistedCandVer !== input.learning_run.candidate_version) ||
      (persistedEvalEp && persistedEvalEp !== input.learning_run.evaluation_episode_id) ||
      (persistedVks.length > 0 && canonicalJson(persistedVks) !== canonicalJson(conclusiveVerdictKeys))
    ) {
      return {
        gate: "reconcile_required",
        option_id: input.option_id,
        reason: `contradictory persisted capability_settle history for ${settleEventId}`,
      };
    }
  }

  const historicalVerdictKeys = new Set<string>(input.existing_conclusive_verdict_keys ?? []);
  const historicalConsumedOptionEvents = new Set<string>();

  for (const fact of allFacts) {
    if (!isTrustedLifecycleFact(fact, "capability_settle")) continue;
    if (String(fact.id) === settleEventId) continue;
    const args = Array.isArray(fact.args) ? fact.args.map(String) : [];
    const histOptEventId = args[4] ?? "";
    const histCandId = args[6] ?? "";
    const histCandVer = args[7] ?? "";
    const histEvalEp = args[8] ?? "";
    for (const vk of args.slice(9)) {
      if (isNonEmptyString(vk)) historicalVerdictKeys.add(vk);
    }
    if (isNonEmptyString(histCandId) && isNonEmptyString(histCandVer) && isNonEmptyString(histEvalEp)) {
      historicalVerdictKeys.add(
        deriveVerdictKey({
          candidate_id: histCandId,
          candidate_version: histCandVer,
          evaluation_episode_id: histEvalEp,
        }),
      );
    }
    if (
      histCandId === input.learning_run.candidate_id &&
      histCandVer === input.learning_run.candidate_version &&
      isNonEmptyString(histOptEventId)
    ) {
      historicalConsumedOptionEvents.add(histOptEventId);
    }
  }

  for (const m of allModels) {
    const spec = isRecord(m.evidence_spec) ? m.evidence_spec : {};
    if (!Array.isArray(spec.recorded_verdict_keys)) continue;
    for (const entry of spec.recorded_verdict_keys) {
      if (!isRecord(entry) || !isNonEmptyString(entry.verdict_key)) continue;
      if (
        entry.settle_event_id === settleEventId &&
        entry.learning_run_id === input.learning_run.learning_run_id
      ) {
        continue;
      }
      historicalVerdictKeys.add(entry.verdict_key);
      if (
        entry.candidate_id === input.learning_run.candidate_id &&
        entry.candidate_version === input.learning_run.candidate_version &&
        isNonEmptyString(entry.option_event_id)
      ) {
        historicalConsumedOptionEvents.add(entry.option_event_id);
      }
    }
  }

  for (const me of allModelEvents) {
    const payload = isRecord(me.payload_json) ? me.payload_json : {};
    if (
      payload.settle_event_id === settleEventId &&
      payload.learning_run_id === input.learning_run.learning_run_id
    ) {
      continue;
    }
    if (
      isNonEmptyString(payload.verdict_key) &&
      (payload.status === "supporting" || payload.status === "contradictory")
    ) {
      historicalVerdictKeys.add(payload.verdict_key);
    }
    if (Array.isArray(payload.audits)) {
      for (const a of payload.audits) {
        if (
          isRecord(a) &&
          isNonEmptyString(a.verdict_key) &&
          (a.status === "supporting" || a.status === "contradictory")
        ) {
          historicalVerdictKeys.add(a.verdict_key);
        }
      }
    }
  }

  if (historicalConsumedOptionEvents.has(evidenceEventId)) {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `STOMP option_event ${evidenceEventId} was already consumed by a prior evaluation run for ${input.learning_run.candidate_id}@${input.learning_run.candidate_version}`,
    };
  }

  const releaseCheck = validateLearningRunForRelease(input.learning_run, {
    source_episode_ids: combinedSourceEpisodes,
    existing_conclusive_verdict_keys: historicalVerdictKeys,
  });
  if (!releaseCheck.ok) {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `invalid LearningRun for settle: ${releaseCheck.errors.join("; ")}`,
    };
  }

  // Point 3B: Verify actual native real STOMP chain and bind evaluation_episode_id to native STOMP evidence
  const [optEventRes, optOutcomeRes, optObsRes] = await Promise.all([
    client.getOptionEventById(evidenceEventId),
    client.getOptionOutcomeByOptionEventId(evidenceEventId),
    client.listOptionObservationsByOptionEventId(evidenceEventId),
  ]);
  const optEvent = oneRow<OptionEventRow>(optEventRes);
  const optOutcome = oneRow<OptionOutcomeRow>(optOutcomeRes);
  if (!optEvent) {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `independent native STOMP option_event not found: ${evidenceEventId}`,
    };
  }
  if (!optOutcome) {
    return {
      gate: "reconcile_required",
      option_id: input.option_id,
      reason: `native STOMP option_event ${evidenceEventId} exists without outcome; reconcile required before settlement`,
    };
  }
  const execJson = isRecord(optEvent.execution_json) ? optEvent.execution_json : {};
  if (
    optEvent.option_id !== option.option_id ||
    optEvent.model_id !== model.model_id ||
    execJson.option_version !== option.lin_version ||
    execJson.mode !== "real" ||
    optOutcome.status !== "success"
  ) {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `STOMP evidence ${evidenceEventId} is not a successful native real execution for ${option.option_id}@${option.lin_version}`,
    };
  }

  const [plannerEventRes, plannerDecisionRes] = await Promise.all([
    client.getPlannerEventById(optEvent.planner_event_id),
    client.getPlannerDecisionByEventId(optEvent.planner_event_id),
  ]);
  const plannerEvent = oneRow<PlannerEventRow>(plannerEventRes);
  const plannerDecision = oneRow<PlannerDecisionRow>(plannerDecisionRes);
  if (!plannerEvent || !plannerDecision || plannerDecision.decision_type !== "execute") {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `STOMP option_event ${evidenceEventId} lacks authoritative Planner execute decision`,
    };
  }
  const decJson = isRecord(plannerDecision.decision_json) ? plannerDecision.decision_json : {};
  if (decJson.option_id !== option.option_id) {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `Planner decision option_id (${String(decJson.option_id)}) does not match ${option.option_id}`,
    };
  }
  const [planRunRes, subtaskEventRes] = await Promise.all([
    client.getPlanRunById(plannerEvent.plan_run_id),
    client.getSubtaskEventById(plannerEvent.subtask_event_id),
  ]);
  const planRun = oneRow<PlanRunRow>(planRunRes);
  const subtaskEvent = oneRow<SubtaskEventRow>(subtaskEventRes);
  if (!planRun || !subtaskEvent || planRun.host_type === "sidecar" || subtaskEvent.subtask_id !== option.subtask_binding) {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `STOMP plan_run/subtask_event for ${evidenceEventId} is missing, sidecar-typed, or mismatched`,
    };
  }

  const stompEpisodeRefs = new Set<string>();
  if (Array.isArray(decJson.evidence_refs)) {
    for (const r of decJson.evidence_refs) {
      if (isNonEmptyString(r)) stompEpisodeRefs.add(r);
    }
  }
  const pCtx = isRecord(plannerEvent.context_json) ? plannerEvent.context_json : {};
  if (Array.isArray(pCtx.evidence_refs)) {
    for (const r of pCtx.evidence_refs) {
      if (isNonEmptyString(r)) stompEpisodeRefs.add(r);
    }
  }
  for (const k of ["evaluation_episode_id", "episode_id"]) {
    if (isNonEmptyString(execJson[k])) stompEpisodeRefs.add(execJson[k] as string);
  }
  for (const obs of rowsToObjects<OptionObservationRow>(optObsRes)) {
    if ((obs.observation_type === "context" || obs.observation_type === "environment") && isRecord(obs.value_json)) {
      for (const k of ["evaluation_episode_id", "episode_id"]) {
        if (isNonEmptyString(obs.value_json[k])) stompEpisodeRefs.add(obs.value_json[k] as string);
      }
    }
  }

  if (!stompEpisodeRefs.has(input.learning_run.evaluation_episode_id)) {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `LearningRun evaluation_episode_id (${input.learning_run.evaluation_episode_id}) is not bound to native STOMP evidence ${evidenceEventId}`,
    };
  }

  const excludedSourceAndLearning = new Set<string>([
    ...combinedSourceEpisodes,
    ...input.learning_run.learning_evidence_refs.filter(isNonEmptyString),
  ]);
  const stompCheckRefs = [
    ...stompEpisodeRefs,
    planRun.plan_run_id,
    ...(isNonEmptyString(planRun.host_session_ref) ? [planRun.host_session_ref] : []),
  ];
  const contaminatedRef = stompCheckRefs.find((ref) => excludedSourceAndLearning.has(ref));
  if (contaminatedRef) {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `native STOMP evidence ${evidenceEventId} references excluded source/learning episode: ${contaminatedRef}`,
    };
  }

  const hasBoundSupportingAudit = input.learning_run.audits.some(
    (audit) =>
      audit.evidence_mode === "real" &&
      audit.status === "supporting" &&
      audit.selected_option_id === option.option_id &&
      audit.selected_option_event_id === evidenceEventId,
  );
  if (!hasBoundSupportingAudit) {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `LearningRun audits lack a real supporting audit bound to selected_option_event_id=${evidenceEventId}`,
    };
  }

  if (option.status === "settled" && model.status === "settled" && Boolean(existingSettleFact)) {
    return {
      gate: "pass",
      option_id: option.option_id,
      model_id: model.model_id,
      status: "settled",
      reused: true,
      event_id: settleEventId,
      verdict_keys: conclusiveVerdictKeys,
    };
  }

  const existingRecordedVerdicts = Array.isArray(modelSpec.recorded_verdict_keys)
    ? modelSpec.recorded_verdict_keys.filter(isRecord)
    : [];
  const newRecordedVerdicts = [
    ...existingRecordedVerdicts,
    ...input.learning_run.audits
      .filter((a) => a.status === "supporting" || a.status === "contradictory")
      .map((a) => ({
        verdict_key: a.verdict_key,
        audit_id: a.audit_id,
        status: a.status,
        candidate_id: a.candidate_id,
        candidate_version: a.candidate_version,
        evaluation_episode_id: a.evaluation_episode_id,
        option_event_id: evidenceEventId,
        learning_run_id: input.learning_run.learning_run_id,
        settle_event_id: settleEventId,
      })),
  ];

  const settleFact = makeGovernanceFactRow({
    id: settleEventId,
    predicate: "governance",
    args: [
      "capability_settle",
      option.option_id,
      model.model_id,
      input.learning_run.learning_run_id,
      evidenceEventId,
      input.arbiter,
      input.learning_run.candidate_id,
      input.learning_run.candidate_version,
      input.learning_run.evaluation_episode_id,
      ...conclusiveVerdictKeys,
    ],
    claim: `capability_settle(${option.option_id}, ${input.learning_run.learning_run_id}, ${input.arbiter})`,
    actor: input.arbiter,
  });

  await client.putGovernedLifecycleAtomic({
    option: { ...option, status: "settled" },
    model: {
      ...model,
      status: "settled",
      j_records: [...new Set([...model.j_records, settleEventId])],
      evidence_spec: {
        ...modelSpec,
        recorded_verdict_keys: newRecordedVerdicts,
      },
    },
    facts: existingSettleFact ? [] : [settleFact],
  });

  return {
    gate: "pass",
    option_id: option.option_id,
    model_id: model.model_id,
    status: "settled",
    reused: false,
    event_id: settleEventId,
    verdict_keys: conclusiveVerdictKeys,
  };
}

export interface ActivateCapabilityReleaseInput {
  option_id: string;
  capability_key?: string;
  actor: string;
  approval_ref?: string;
  evaluated_at?: number;
  reason?: string;
}

export async function activateCapabilityRelease(
  input: ActivateCapabilityReleaseInput,
): Promise<{
  gate: "pass" | "blocked";
  option_id: string;
  capability_key?: string;
  release_id?: string;
  archived_release_ids?: string[];
  reused?: boolean;
  reason?: string;
}> {
  if (!isNonEmptyString(input.option_id) || !isNonEmptyString(input.actor)) {
    return { gate: "blocked", option_id: input.option_id ?? "", reason: "option_id and actor are required" };
  }
  const client = getMemoryClient();
  const option = oneRow<OptionRow>(await client.getOptionById(input.option_id));
  if (!option) return { gate: "blocked", option_id: input.option_id, reason: `option not found: ${input.option_id}` };
  if (isBuiltinExecutionChannel(option)) {
    return { gate: "blocked", option_id: input.option_id, reason: "built-in execution channels cannot enter active_release" };
  }
  const model = oneRow<ModelRow>(await client.getModelById(option.model_binding));
  if (!model || model.option_id !== option.option_id) {
    return { gate: "blocked", option_id: input.option_id, reason: "option/model binding missing or invalid" };
  }
  if (option.status !== "settled" || model.status !== "settled") {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `active_release requires settled Option and Model (got option=${option.status}, model=${model.status})`,
    };
  }

  const modelSpec = isRecord(model.evidence_spec) ? model.evidence_spec : {};
  const regCandidate = isNonEmptyString(modelSpec.candidate_id)
    ? oneRow<ProceduralCandidateRow>(await client.getProceduralCandidateById(modelSpec.candidate_id))
    : undefined;
  const releaseAuth = await verifySettlementOrReleaseAuthority({
    option,
    model,
    regCandidate,
    actor: input.actor,
    approval_ref: input.approval_ref,
    evaluated_at: input.evaluated_at,
  });
  if (!releaseAuth.ok) {
    return { gate: "blocked", option_id: input.option_id, reason: releaseAuth.reason };
  }

  const capabilityKey = isNonEmptyString(input.capability_key) ? input.capability_key : option.pi_ref;
  const allFacts = await client.listAllFactRows();
  const trustedReleasesForKey = allFacts.filter((row) => {
    if (!isTrustedLifecycleFact(row, "active_release")) return false;
    const args = Array.isArray(row.args) ? row.args : [];
    return args[1] === capabilityKey;
  });
  const activeReleasesForKey = trustedReleasesForKey.filter((row) => row.status === "in");
  const currentTargetActive = activeReleasesForKey.find((row) => {
    const args = Array.isArray(row.args) ? row.args : [];
    return args[2] === option.option_id && args[3] === option.lin_version;
  });

  if (activeReleasesForKey.length === 1 && currentTargetActive) {
    return {
      gate: "pass",
      option_id: option.option_id,
      capability_key: capabilityKey,
      release_id: String(currentTargetActive.id),
      archived_release_ids: [],
      reused: true,
    };
  }

  const archivedCountForTarget = trustedReleasesForKey.filter((row) => {
    const args = Array.isArray(row.args) ? row.args : [];
    return row.status !== "in" && args[2] === option.option_id && args[3] === option.lin_version;
  }).length;
  const releaseSeed = archivedCountForTarget === 0
    ? { capability_key: capabilityKey, option_id: option.option_id, lin_version: option.lin_version }
    : { capability_key: capabilityKey, option_id: option.option_id, lin_version: option.lin_version, activation_seq: archivedCountForTarget };
  const releaseId = deterministicFactId("gov_release", releaseSeed);

  const archivedFacts: FactRow[] = [];
  const archivedIds: string[] = [];
  for (const prior of activeReleasesForKey) {
    if (String(prior.id) === releaseId) continue;
    archivedIds.push(String(prior.id));
    archivedFacts.push({
      ...prior,
      status: "archived",
      updated_at: Date.now() / 1000,
    });
  }

  const releaseFact = makeGovernanceFactRow({
    id: releaseId,
    predicate: "governance",
    args: [
      "active_release",
      capabilityKey,
      option.option_id,
      option.lin_version,
      input.actor,
      input.reason ?? "governed active_release selection",
    ],
    claim: `active_release(${capabilityKey}, ${option.option_id}, ${option.lin_version})`,
    actor: input.actor,
  });

  await client.putGovernedLifecycleAtomic({ facts: [...archivedFacts, releaseFact] });
  return {
    gate: "pass",
    option_id: option.option_id,
    capability_key: capabilityKey,
    release_id: releaseId,
    archived_release_ids: archivedIds,
    reused: false,
  };
}

export async function revokeCapability(
  optionId: string,
  arbiter: string,
  reason: string,
): Promise<{
  gate: "pass" | "blocked";
  option_id: string;
  model_id?: string;
  status?: "revoked";
  archived_release_ids?: string[];
  event_id?: string;
  demotion_event_id?: string;
  reused?: boolean;
  reason?: string;
}> {
  if (!isNonEmptyString(optionId) || !isNonEmptyString(arbiter) || !isNonEmptyString(reason)) {
    return { gate: "blocked", option_id: optionId ?? "", reason: "optionId, arbiter, and reason are required" };
  }
  const client = getMemoryClient();
  const option = oneRow<OptionRow>(await client.getOptionById(optionId));
  if (!option) return { gate: "blocked", option_id: optionId, reason: `option not found: ${optionId}` };
  if (isBuiltinExecutionChannel(option)) {
    return {
      gate: "blocked",
      option_id: optionId,
      reason: "built-in execution channels are controlled by plugin versions, not asset revocation",
    };
  }
  const model = oneRow<ModelRow>(await client.getModelById(option.model_binding));
  const revokeEventId = deterministicFactId("gov_revoke", { option_id: optionId, arbiter, reason });
  const demotionEventId = deterministicFactId("rev_demotion", { option_id: optionId, arbiter, reason });

  const allFacts = await client.listAllFactRows();
  const activeReleasesForOption = allFacts.filter((row) => {
    if (row.status !== "in" || !isTrustedLifecycleFact(row, "active_release")) return false;
    const args = Array.isArray(row.args) ? row.args : [];
    return args[2] === optionId;
  });
  const hasRevokeFact = allFacts.some((row) => String(row.id) === revokeEventId);
  const hasDemotionFact = allFacts.some((row) => String(row.id) === demotionEventId);

  if (
    option.status === "revoked" &&
    (!model || model.status === "retracted") &&
    activeReleasesForOption.length === 0 &&
    hasRevokeFact &&
    hasDemotionFact
  ) {
    return {
      gate: "pass",
      option_id: optionId,
      model_id: model?.model_id,
      status: "revoked",
      archived_release_ids: [],
      event_id: revokeEventId,
      demotion_event_id: demotionEventId,
      reused: true,
    };
  }

  const archivedReleaseFacts: FactRow[] = activeReleasesForOption.map((row) => ({
    ...row,
    status: "archived",
    updated_at: Date.now() / 1000,
  }));
  const factsToWrite: FactRow[] = [...archivedReleaseFacts];
  if (!hasRevokeFact) {
    factsToWrite.push(
      makeGovernanceFactRow({
        id: revokeEventId,
        predicate: "governance",
        args: ["capability_revoke", optionId, model?.model_id ?? "", arbiter, reason],
        claim: `capability_revoke(${optionId}, ${arbiter}, ${reason})`,
        actor: arbiter,
      }),
    );
  }
  if (!hasDemotionFact) {
    factsToWrite.push(
      makeGovernanceFactRow({
        id: demotionEventId,
        predicate: "revision",
        args: ["demotion_index", optionId, arbiter, reason],
        claim: `demotion_index(${optionId}, ${arbiter}, ${reason})`,
        actor: arbiter,
        premiseIds: [revokeEventId],
      }),
    );
  }

  await client.putGovernedLifecycleAtomic({
    option: { ...option, status: "revoked" },
    model: model
      ? {
          ...model,
          status: "retracted",
          j_records: [...new Set([...model.j_records, revokeEventId])],
        }
      : undefined,
    facts: factsToWrite,
  });

  return {
    gate: "pass",
    option_id: optionId,
    model_id: model?.model_id,
    status: "revoked",
    archived_release_ids: activeReleasesForOption.map((row) => String(row.id)),
    event_id: revokeEventId,
    demotion_event_id: demotionEventId,
    reused: false,
  };
}

export interface RollbackCapabilityReleaseInput {
  capability_key: string;
  target_prior_option_id: string;
  new_option_id: string;
  new_model_id: string;
  new_version: string;
  actor: string;
  approval_ref: string;
  package_ref: string;
  package_hash: string;
  mandate: MandateInput;
  package_files?: readonly PackageFileEntry[];
  policy_package?: TrajectoryPolicyPackage;
  idempotency_key: string;
  namespace?: string;
}

/**
 * ADR 0.5.1 §10 rollback-by-new-version: publishes a new governed probation Option/Model
 * version pointing to an approved prior package with parent lineage, never mutating or
 * reloading a revoked/dormant asset in place.
 */
export async function rollbackCapabilityRelease(
  input: RollbackCapabilityReleaseInput,
): Promise<{
  gate: "pass" | "blocked" | "reconcile_required";
  candidate_id?: string;
  option_id?: string;
  model_id?: string;
  reused?: boolean;
  reason?: string;
}> {
  if (input.new_option_id === input.target_prior_option_id) {
    return {
      gate: "blocked",
      reason: "rollback must publish a new governed Option version and never reload or mutate a revoked/historical Option in place",
    };
  }
  const client = getMemoryClient();
  const priorOption = oneRow<OptionRow>(await client.getOptionById(input.target_prior_option_id));
  if (!priorOption) {
    return { gate: "blocked", reason: `prior option not found: ${input.target_prior_option_id}` };
  }
  if (isBuiltinExecutionChannel(priorOption)) {
    return { gate: "blocked", reason: "built-in channels cannot be rolled back through capability lifecycle" };
  }
  const priorModel = oneRow<ModelRow>(await client.getModelById(priorOption.model_binding));
  const priorSubtask = oneRow<SubtaskRow>(await client.getSubtaskById(priorOption.subtask_binding));
  if (!priorModel || !priorSubtask) {
    return { gate: "blocked", reason: `prior option ${input.target_prior_option_id} lacks subtask or model lineage` };
  }
  if (priorOption.status !== "settled" || priorModel.status !== "settled") {
    return {
      gate: "blocked",
      reason: `rollback target ${input.target_prior_option_id} must be a settled non-revoked prior version (got option=${priorOption.status}, model=${priorModel.status})`,
    };
  }
  const priorSpec = isRecord(priorModel.evidence_spec) ? priorModel.evidence_spec : {};
  if (isNonEmptyString(priorSpec.package_hash) && input.package_hash !== priorSpec.package_hash) {
    return {
      gate: "blocked",
      reason: `rollback package_hash (${input.package_hash}) must match verified prior version package_hash (${priorSpec.package_hash})`,
    };
  }
  const cleanBeta = isRecord(priorOption.beta_success)
    ? Object.fromEntries(
        Object.entries(priorOption.beta_success).filter(
          ([k]) =>
            ![
              "package_hash",
              "candidate_id",
              "policy_id",
              "policy_version",
              "declared_effects",
              "source_episode_ids",
            ].includes(k),
        ),
      )
    : {};
  const cleanEvidenceSpec = Object.fromEntries(
    Object.entries(priorSpec).filter(
      ([k]) =>
        ![
          "candidate_id",
          "candidate_kind",
          "source_kind",
          "source_ref",
          "source_episode_ids",
          "package_ref",
          "package_hash",
          "approval_ref",
          "approval_kind",
          "standing_policy_id",
          "standing_policy_version",
          "approved_actor_ref",
          "approved_budget",
          "namespace",
          "principal_id",
          "task_family",
          "procedure_family",
          "policy_version",
          "declared_effects",
          "calibration",
          "recorded_verdict_keys",
        ].includes(k),
    ),
  );
  const priorCandidate = isNonEmptyString(priorSpec.candidate_id)
    ? oneRow<ProceduralCandidateRow>(await client.getProceduralCandidateById(priorSpec.candidate_id))
    : undefined;
  const priorAllowedEffects = Array.isArray(priorSpec.declared_effects) && priorSpec.declared_effects.every(isNonEmptyString)
    ? [...priorSpec.declared_effects]
    : priorCandidate &&
        isRecord(priorCandidate.task_signature) &&
        isRecord(priorCandidate.task_signature.applicable_scope) &&
        Array.isArray(priorCandidate.task_signature.applicable_scope.allowed_effects)
      ? priorCandidate.task_signature.applicable_scope.allowed_effects.filter(isNonEmptyString)
      : [];
  const priorCtx = isRecord(priorSubtask.context) ? priorSubtask.context : {};
  const priorNamespace = isNonEmptyString(priorCtx.namespace)
    ? priorCtx.namespace
    : isNonEmptyString(priorSpec.namespace)
      ? priorSpec.namespace
      : null;
  if (input.namespace !== undefined && !isNonEmptyString(input.namespace)) {
    return { gate: "blocked", reason: "rollback namespace must be a non-empty string when provided" };
  }
  if (isNonEmptyString(input.namespace) && priorNamespace !== null && input.namespace !== priorNamespace) {
    return {
      gate: "blocked",
      reason: `rollback namespace (${input.namespace}) does not match prior capability namespace (${priorNamespace})`,
    };
  }
  const resolvedNamespace = isNonEmptyString(input.namespace) ? input.namespace : priorNamespace;
  if (!resolvedNamespace) {
    return { gate: "blocked", reason: "missing required namespace for rollbackCapabilityRelease" };
  }
  const resolvedPrincipalId =
    "principal_id" in priorCtx && (priorCtx.principal_id === null || isNonEmptyString(priorCtx.principal_id))
      ? priorCtx.principal_id
      : priorSpec.principal_id === null || isNonEmptyString(priorSpec.principal_id)
        ? priorSpec.principal_id
        : null;
  const rollbackSubtask: SubtaskRow = {
    ...priorSubtask,
    context: {
      ...priorCtx,
      namespace: resolvedNamespace,
      principal_id: resolvedPrincipalId,
    },
  };
  const rollbackTaskSignature =
    input.policy_package?.trajectory_scope.task_signature ??
    (priorCandidate && isRecord(priorCandidate.task_signature)
      ? {
          ...priorCandidate.task_signature,
          ...(priorAllowedEffects.length > 0 && !isRecord(priorCandidate.task_signature.applicable_scope)
            ? { applicable_scope: { allowed_effects: priorAllowedEffects } }
            : {}),
        }
      : {
          goal: priorSubtask.goal,
          capability_key: input.capability_key,
          rollback_from: priorOption.option_id,
          ...(priorAllowedEffects.length > 0
            ? { applicable_scope: { allowed_effects: priorAllowedEffects } }
            : {}),
        });
  const candidateKind: CandidateKind = priorOption.pi_type === "natural_language" ? "trajectory_policy" : "concrete_option";
  const identified = await identifyProceduralCandidate({
    candidate_kind: candidateKind,
    source_kind: candidateKind === "trajectory_policy" ? "trajectory" : "skill",
    source_ref: `rollback:${priorOption.option_id}@${priorOption.lin_version}`,
    task_signature: rollbackTaskSignature,
    proposed_subtask: rollbackSubtask,
    proposed_option: {
      ...priorOption,
      option_id: input.new_option_id,
      model_binding: input.new_model_id,
      lin_version: input.new_version,
      beta_success: cleanBeta,
      eps_value: null as unknown as number,
      eps_source: "uncalibrated",
      status: "probation",
      parent_option_id: priorOption.option_id,
      parent_version: priorOption.lin_version,
      origin_event_id: priorModel.j_records[0] ?? `rollback_${priorOption.option_id}`,
    },
    proposed_model: {
      ...priorModel,
      model_id: input.new_model_id,
      option_id: input.new_option_id,
      claim: "uncalibrated",
      lin_version: input.new_version,
      achievable_probability: null as unknown as number,
      calibration_history: [
        { observed: false, achievable_probability: null, prediction_error: null, eps_value: null },
      ],
      prediction_error: null as unknown as number,
      cost_model: { observed: false, monetary: null, latency_ms: null },
      eps_value: null as unknown as number,
      eps_source: "uncalibrated",
      status: "probation",
      j_records: [],
      evidence_spec: {
        ...cleanEvidenceSpec,
        ...(Array.isArray(priorSpec.source_episode_ids)
          ? { source_episode_ids: [...priorSpec.source_episode_ids] }
          : {}),
      },
    },
    package_ref: input.package_ref,
    evidence_mode: "real",
    namespace: resolvedNamespace,
    principal_id: resolvedPrincipalId,
    idempotency_key: input.idempotency_key,
  });
  if (identified.gate !== "pass") return { gate: "blocked", reason: identified.reason };

  const approved = await approveProceduralCandidate({
    candidate_id: identified.candidate_id,
    actor: input.actor,
    approval_ref: input.approval_ref,
    package_files: input.package_files,
    policy_package: input.policy_package,
  });
  if (approved.gate !== "pass") {
    return { gate: "blocked", candidate_id: identified.candidate_id, reason: approved.reason };
  }

  const registered = await registerApprovedCandidate({
    candidate_id: identified.candidate_id,
    package_hash: input.package_hash,
    mandate: input.mandate,
    package_files: input.package_files,
    policy_package: input.policy_package,
  });
  return {
    gate: registered.gate,
    candidate_id: identified.candidate_id,
    option_id: registered.option_id,
    model_id: registered.model_id,
    reused: registered.reused,
    reason: registered.reason,
  };
}

export interface ProposePolicyMergeInput {
  parent_packages: readonly TrajectoryPolicyPackage[];
  merged_package: TrajectoryPolicyPackage;
  proposed_subtask: SubtaskRow | Record<string, unknown>;
  proposed_option: OptionInput | Record<string, unknown>;
  proposed_model: ModelRow | Record<string, unknown>;
  package_ref: string;
  evidence_mode: EvidenceMode;
  namespace: string;
  principal_id?: string | null;
  idempotency_key: string;
}

export async function proposePolicyMerge(input: ProposePolicyMergeInput): Promise<{
  gate: "pass" | "blocked";
  candidate_id: string;
  reused: boolean;
  requires_reevaluation: boolean;
  material_changes: string[];
  deduplicated_source_episodes: string[];
  reason?: string;
}> {
  if (!Array.isArray(input.parent_packages) || input.parent_packages.length < 2) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      requires_reevaluation: true,
      material_changes: [],
      deduplicated_source_episodes: [],
      reason: "policy merge requires at least two parent_packages",
    };
  }
  for (const parent of input.parent_packages) {
    const valid = validateTrajectoryPolicyPackage(parent);
    if (!valid.ok) {
      return {
        gate: "blocked",
        candidate_id: "",
        reused: false,
        requires_reevaluation: true,
        material_changes: [],
        deduplicated_source_episodes: [],
        reason: `invalid parent policy package: ${valid.errors.join("; ")}`,
      };
    }
  }
  const mergedValid = validateTrajectoryPolicyPackage(input.merged_package);
  if (!mergedValid.ok) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      requires_reevaluation: true,
      material_changes: [],
      deduplicated_source_episodes: [],
      reason: `invalid merged policy package: ${mergedValid.errors.join("; ")}`,
    };
  }
  if (!isNonEmptyString(input.merged_package.provenance.merge_rule_version)) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      requires_reevaluation: true,
      material_changes: [],
      deduplicated_source_episodes: [],
      reason: "merged policy package requires provenance.merge_rule_version",
    };
  }

  // Verify immutable version bump, unique parents, exact parent_policy_refs, and compatible namespace/principal
  const namespaces = new Set(input.parent_packages.map((p) => p.trajectory_scope.namespace));
  if (
    namespaces.size > 1 ||
    !namespaces.has(input.merged_package.trajectory_scope.namespace) ||
    !namespaces.has(input.namespace)
  ) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      requires_reevaluation: true,
      material_changes: [],
      deduplicated_source_episodes: [],
      reason: "incompatible trajectory_scope.namespace across merge parents",
    };
  }
  const expectedPrincipal = input.principal_id ?? null;
  const principals = new Set(input.parent_packages.map((p) => p.trajectory_scope.principal_id ?? null));
  if (
    principals.size > 1 ||
    !principals.has(input.merged_package.trajectory_scope.principal_id ?? null) ||
    !principals.has(expectedPrincipal)
  ) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      requires_reevaluation: true,
      material_changes: [],
      deduplicated_source_episodes: [],
      reason: "incompatible trajectory_scope.principal_id across merge parents",
    };
  }
  const seenParentKeys = new Set<string>();
  for (const parent of input.parent_packages) {
    const parentKey = `${parent.policy_id}@${parent.version}`;
    if (seenParentKeys.has(parentKey)) {
      return {
        gate: "blocked",
        candidate_id: "",
        reused: false,
        requires_reevaluation: true,
        material_changes: [],
        deduplicated_source_episodes: [],
        reason: `duplicate parent policy in merge request: ${parentKey}`,
      };
    }
    seenParentKeys.add(parentKey);
    if (
      parent.policy_id === input.merged_package.policy_id &&
      parent.version === input.merged_package.version
    ) {
      return {
        gate: "blocked",
        candidate_id: "",
        reused: false,
        requires_reevaluation: true,
        material_changes: [],
        deduplicated_source_episodes: [],
        reason: "merged policy must create a new immutable version rather than overwriting a verified parent",
      };
    }
    const hasParentRef = input.merged_package.parent_policy_refs.some(
      (ref) => ref.policy_id === parent.policy_id && ref.version === parent.version,
    );
    if (!hasParentRef) {
      return {
        gate: "blocked",
        candidate_id: "",
        reused: false,
        requires_reevaluation: true,
        material_changes: [],
        deduplicated_source_episodes: [],
        reason: `merged package missing parent_policy_ref for ${parent.policy_id}@${parent.version}`,
      };
    }
  }

  const mergedParentKeys = input.merged_package.parent_policy_refs.map(
    (ref) => `${ref.policy_id}@${ref.version}`,
  );
  if (
    mergedParentKeys.length !== seenParentKeys.size ||
    new Set(mergedParentKeys).size !== mergedParentKeys.length ||
    mergedParentKeys.some((key) => !seenParentKeys.has(key))
  ) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      requires_reevaluation: true,
      material_changes: [],
      deduplicated_source_episodes: [],
      reason: "merged package parent_policy_refs must exactly match the declared parent policy IDs/versions without duplicates",
    };
  }

  // Reject merging any revoked parent policy version
  const allOptions = await getMemoryClient().listOptions();
  for (const parent of input.parent_packages) {
    const isRevokedParent = allOptions.some((opt) => {
      if (opt.status !== "revoked") return false;
      const beta = isRecord(opt.beta_success) ? opt.beta_success : {};
      return beta.policy_id === parent.policy_id && beta.policy_version === parent.version;
    });
    if (isRevokedParent) {
      return {
        gate: "blocked",
        candidate_id: "",
        reused: false,
        requires_reevaluation: true,
        material_changes: [],
        deduplicated_source_episodes: [],
        reason: `cannot merge revoked parent policy ${parent.policy_id}@${parent.version}`,
      };
    }
  }

  const expectedEpisodeUnion = [...new Set(input.parent_packages.flatMap((p) => p.source_episode_ids))].sort();
  const actualEpisodes = [...new Set(input.merged_package.source_episode_ids)].sort();
  if (
    input.merged_package.source_episode_ids.length !== actualEpisodes.length ||
    JSON.stringify(expectedEpisodeUnion) !== JSON.stringify(actualEpisodes)
  ) {
    return {
      gate: "blocked",
      candidate_id: "",
      reused: false,
      requires_reevaluation: true,
      material_changes: [],
      deduplicated_source_episodes: expectedEpisodeUnion,
      reason: "merged package source_episode_ids must equal deduplicated union of parent source episodes without duplicates",
    };
  }

  // Detect material changes against ALL parent packages (not only parent[0])
  const materialChangeSet = new Set<string>();
  for (const parent of input.parent_packages) {
    if (input.merged_package.condition !== parent.condition) materialChangeSet.add("condition");
    if (canonicalJson(input.merged_package.trajectory_scope) !== canonicalJson(parent.trajectory_scope)) {
      materialChangeSet.add("trajectory_scope");
    }
    if (canonicalJson(input.merged_package.compatible_actions) !== canonicalJson(parent.compatible_actions)) {
      materialChangeSet.add("compatible_actions");
    }
    if (canonicalJson(input.merged_package.declared_effects) !== canonicalJson(parent.declared_effects)) {
      materialChangeSet.add("declared_effects");
    }
    if (canonicalJson(input.merged_package.expected_effects) !== canonicalJson(parent.expected_effects)) {
      materialChangeSet.add("expected_effects");
    }
    if (canonicalJson(input.merged_package.failure_evidence) !== canonicalJson(parent.failure_evidence)) {
      materialChangeSet.add("failure_evidence");
    }
  }
  const materialChanges = [...materialChangeSet].sort();
  const baseProposedModel = isRecord(input.proposed_model) ? input.proposed_model : {};
  const baseEvidenceSpec = isRecord(baseProposedModel.evidence_spec) ? baseProposedModel.evidence_spec : {};
  const mergedProposedModel: Record<string, unknown> = {
    ...baseProposedModel,
    evidence_spec: {
      ...baseEvidenceSpec,
      declared_effects: [...input.merged_package.declared_effects],
      source_episode_ids: expectedEpisodeUnion,
      material_changes: materialChanges,
      requires_reevaluation: materialChanges.length > 0,
      policy_package_hash: input.merged_package.provenance.normalized_policy_hash,
    },
  };

  const identified = await identifyProceduralCandidate({
    candidate_kind: "trajectory_policy",
    source_kind: "trajectory",
    source_ref: `merge:${input.parent_packages.map((p) => `${p.policy_id}@${p.version}`).join("+")}`,
    task_signature: input.merged_package.trajectory_scope.task_signature,
    proposed_subtask: input.proposed_subtask,
    proposed_option: input.proposed_option,
    proposed_model: mergedProposedModel,
    package_ref: input.package_ref,
    evidence_mode: input.evidence_mode,
    namespace: input.namespace,
    principal_id: input.principal_id ?? null,
    idempotency_key: input.idempotency_key,
  });
  return {
    gate: identified.gate,
    candidate_id: identified.candidate_id,
    reused: identified.reused,
    requires_reevaluation: materialChanges.length > 0,
    material_changes: materialChanges,
    deduplicated_source_episodes: expectedEpisodeUnion,
    reason: identified.reason,
  };
}

export interface PropagateCapabilityDemotionInput {
  premise_fact_id: string;
  actor: string;
  reason: string;
  rule_id?: string;
  generated?: boolean;
  unsafe_recursion?: boolean;
  unsafe_negation?: boolean;
  raw_cozoscript?: string | null;
  authority_effects?: Partial<FixedHornAuthorityEffects>;
  demote_affected_options?: boolean;
}

export async function propagateCapabilityDemotion(
  input: PropagateCapabilityDemotionInput,
): Promise<{
  gate: "pass" | "blocked";
  affected_fact_ids: string[];
  preserved_by_alternative_justification_ids: string[];
  affected_option_ids: string[];
  demoted_option_ids: string[];
  reason?: string;
}> {
  if (!isNonEmptyString(input.premise_fact_id) || !isNonEmptyString(input.actor) || !isNonEmptyString(input.reason)) {
    return {
      gate: "blocked",
      affected_fact_ids: [],
      preserved_by_alternative_justification_ids: [],
      affected_option_ids: [],
      demoted_option_ids: [],
      reason: "premise_fact_id, actor, and reason are required",
    };
  }
  const ruleId = input.rule_id ?? "affected";
  const boundary = validateFixedHornRuleBoundary({
    rule_id: ruleId,
    generated: input.generated ?? false,
    unsafe_recursion: input.unsafe_recursion,
    unsafe_negation: input.unsafe_negation,
    raw_cozoscript: input.raw_cozoscript,
  });
  if (!boundary.ok) {
    return {
      gate: "blocked",
      affected_fact_ids: [],
      preserved_by_alternative_justification_ids: [],
      affected_option_ids: [],
      demoted_option_ids: [],
      reason: boundary.errors.join("; "),
    };
  }
  if (ruleId !== "affected") {
    return {
      gate: "blocked",
      affected_fact_ids: [],
      preserved_by_alternative_justification_ids: [],
      affected_option_ids: [],
      demoted_option_ids: [],
      reason: `propagateCapabilityDemotion requires rule_id="affected" (got ${ruleId})`,
    };
  }
  const consequenceCheck = validateFixedHornConsequence({
    rule_id: ruleId,
    generated: input.generated ?? false,
    read_only: true,
    authority_effects: {
      transfers_support: false,
      grants_canonical_fact_status: false,
      expands_mandate: false,
      expands_budget: false,
      grants_execution_authority: false,
      ...input.authority_effects,
    },
  });
  if (!consequenceCheck.ok) {
    return {
      gate: "blocked",
      affected_fact_ids: [],
      preserved_by_alternative_justification_ids: [],
      affected_option_ids: [],
      demoted_option_ids: [],
      reason: consequenceCheck.errors.join("; "),
    };
  }

  const client = getMemoryClient();
  const [affectedSet, justifications, allFacts, activeRules, allOptions] = await Promise.all([
    findAffectedFacts(input.premise_fact_id, false),
    client.listJustifications(),
    client.listAllFacts(),
    client.listActiveRules(),
    client.listOptions(),
  ]);
  const affectedFactIds = [...affectedSet].filter((id) => id !== input.premise_fact_id).sort();
  const activeFactIds = new Set(allFacts.filter((f) => f.status === "in").map((f) => f.id));
  const activeRuleIds = new Set(activeRules.map((r) => r.rule_id));
  const invalidatedSet = new Set<string>([input.premise_fact_id, ...affectedFactIds]);

  // Fixed-point preservation: facts remain preserved if they have an active justification
  // using an active rule whose premises are all preserved (handles 2+ hop graphs cleanly).
  const preserved = new Set<string>(
    [...activeFactIds].filter((id) => !invalidatedSet.has(id)),
  );
  let changed = true;
  while (changed) {
    changed = false;
    for (const derivedId of affectedFactIds) {
      if (preserved.has(derivedId)) continue;
      const hasValidAlt = justifications.some(
        (j) =>
          j.active &&
          j.derived_id === derivedId &&
          activeRuleIds.has(j.rule_id) &&
          j.premise_ids.length > 0 &&
          j.premise_ids.every((p) => preserved.has(p)),
      );
      if (hasValidAlt) {
        preserved.add(derivedId);
        changed = true;
      }
    }
  }
  const preservedByAlternative = affectedFactIds.filter((id) => preserved.has(id)).sort();

  const unpreservedAffected = new Set<string>([
    input.premise_fact_id,
    ...affectedFactIds.filter((id) => !preservedByAlternative.includes(id)),
  ]);

  const affectedOptionIds: string[] = [];
  for (const option of allOptions) {
    if (isBuiltinExecutionChannel(option)) continue;
    if (option.status !== "probation" && option.status !== "settled") continue;
    const reqs =
      isRecord(option.i_preconditions) && Array.isArray(option.i_preconditions.requires)
        ? option.i_preconditions.requires.map(String)
        : [];
    const dependsOnAffected =
      option.j_premise_ids.some((id) => unpreservedAffected.has(id)) ||
      reqs.some((req) => unpreservedAffected.has(req));
    if (dependsOnAffected) affectedOptionIds.push(option.option_id);
  }
  affectedOptionIds.sort();

  const demotedOptionIds: string[] = [];
  if (input.demote_affected_options !== false) {
    for (const optionId of affectedOptionIds) {
      const revoked = await revokeCapability(optionId, input.actor, `scoped_contradiction:${input.premise_fact_id}:${input.reason}`);
      if (revoked.gate === "pass") demotedOptionIds.push(optionId);
    }
  }

  return {
    gate: "pass",
    affected_fact_ids: affectedFactIds,
    preserved_by_alternative_justification_ids: preservedByAlternative.sort(),
    affected_option_ids: affectedOptionIds,
    demoted_option_ids: demotedOptionIds,
  };
}
