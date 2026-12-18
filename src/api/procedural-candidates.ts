import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { getMemoryClient } from "../memory/client";
import type { FactRow } from "../memory/mnesticClient";
import type { ModelRow, OptionInput, OptionRow, SubtaskRow } from "../memory/assets";
import type { OptionEventRow, OptionOutcomeRow } from "../memory/planner";
import { factToRow, memory_get } from "./memory";
import { findAffectedFacts } from "./revision";
import type { MandateInput } from "./telemetry";
import {
  canonicalJson,
  computeNormalizedPolicyHash,
  deriveCandidateId,
  sha256Hex,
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
const LIFECYCLE_FACT_VERIFY = "stage-a-lifecycle-v0.5.1";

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
  if (fact.verify !== LIFECYCLE_FACT_VERIFY) return false;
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
    linVersion: "0.5.1",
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

function normalizeOptionRow(
  raw: Record<string, unknown>,
  extraBetaMeta?: Record<string, unknown>,
): OptionRow {
  const rawBeta = isRecord(raw.beta_success) ? raw.beta_success : {};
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
    eps_value: Number.isFinite(raw.eps_value) ? Number(raw.eps_value) : 0.5,
    eps_source: String(raw.eps_source ?? "uncalibrated"),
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
  return {
    model_id: String(raw.model_id),
    option_id: String(raw.option_id),
    claim: String(raw.claim ?? "uncalibrated"),
    layer: String(raw.layer ?? "model"),
    achievable_probability: Number.isFinite(raw.achievable_probability) ? Number(raw.achievable_probability) : 0,
    calibration_history: Array.isArray(raw.calibration_history) ? raw.calibration_history : [],
    prediction_error: Number.isFinite(raw.prediction_error) ? Number(raw.prediction_error) : 0,
    cost_model: isRecord(raw.cost_model) ? raw.cost_model : { observed: false },
    theta_version: String(raw.theta_version ?? "1.0"),
    estimated_initiation_region: String(raw.estimated_initiation_region ?? ""),
    eps_type: String(raw.eps_type ?? "confidence"),
    eps_value: Number.isFinite(raw.eps_value) ? Number(raw.eps_value) : 0.5,
    eps_source: String(raw.eps_source ?? "uncalibrated"),
    status: "probation",
    j_records: [...new Set([...existingJ, governanceFactId])],
    lin_source: String(raw.lin_source ?? "stage-a-candidate"),
    lin_version: String(raw.lin_version ?? "1.0"),
    lin_theta: typeof raw.lin_theta === "string" ? raw.lin_theta : null,
    lin_actor: String(raw.lin_actor ?? "stage-a-lifecycle"),
    verify: String(raw.verify ?? "stage-a-governed"),
    reasoning_spec: raw.reasoning_spec ?? null,
    evidence_spec: { ...existingEvidence, ...evidenceMeta },
    evaluation_spec: raw.evaluation_spec ?? null,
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
  const namespace =
    isNonEmptyString(input.namespace)
      ? input.namespace
      : isNonEmptyString(subtaskContext.namespace)
        ? subtaskContext.namespace
        : "default";
  const principalId =
    input.principal_id !== undefined
      ? input.principal_id
      : typeof subtaskContext.principal_id === "string"
        ? subtaskContext.principal_id
        : null;
  const candidateId = deriveCandidateId({
    namespace,
    principal_id: principalId,
    idempotency_key: input.idempotency_key,
  });

  const now = Date.now() / 1000;
  const candidateKind: CandidateKind = input.candidate_kind ?? "concrete_option";
  const row: ProceduralCandidateRow = {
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

  const validation = validateInitialCandidateRow(row);
  if (!validation.ok) {
    return { gate: "blocked", candidate_id: candidateId, reused: false, reason: validation.errors.join("; ") };
  }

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
      return { gate: "pass", candidate_id: candidate.candidate_id, reused: true, approval_event_id: approvalEventId };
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
    args: ["candidate_approve", candidate.candidate_id, input.actor, input.approval_ref],
    claim: `candidate_approve(${candidate.candidate_id}, ${input.actor}, ${input.approval_ref})`,
    actor: input.actor,
  });
  await client.putGovernedLifecycleAtomic({ candidate: updated, facts: [approvalFact] });
  return { gate: "pass", candidate_id: candidate.candidate_id, reused: false, approval_event_id: approvalEventId };
}

export interface RegisterApprovedCandidateInput {
  candidate_id: string;
  package_hash: string;
  mandate: unknown;
  package_files?: readonly PackageFileEntry[];
  policy_package?: TrajectoryPolicyPackage;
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

export async function registerApprovedCandidate(
  input: RegisterApprovedCandidateInput,
): Promise<{
  gate: "pass" | "blocked" | "reconcile_required";
  option_id?: string;
  model_id?: string;
  reused?: boolean;
  reconciled?: boolean;
  registration_event_id?: string;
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
  if (!isNonEmptyString(candidate.proposed_option.pi_ref)) {
    return { gate: "blocked", reason: "proposed_option.pi_ref is required" };
  }
  if (input.package_files !== undefined && input.policy_package !== undefined) {
    return { gate: "blocked", reason: "mixed concrete package_files and trajectory policy_package in one candidate is forbidden" };
  }

  // Verify immutable package_hash against actual package contents or TrajectoryPolicyPackage
  let nlBetaMeta: Record<string, unknown> | undefined;
  let declaredEffects: string[] = [];
  let policyVersion: string | null = null;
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
    const subtaskCtx = isRecord(candidate.proposed_subtask.context) ? candidate.proposed_subtask.context : {};
    if (isNonEmptyString(subtaskCtx.namespace) && input.policy_package.trajectory_scope.namespace !== subtaskCtx.namespace) {
      return {
        gate: "blocked",
        reason: `trajectory_policy namespace (${input.policy_package.trajectory_scope.namespace}) does not match candidate subtask namespace (${subtaskCtx.namespace})`,
      };
    }
    const proposedPiRef = String(candidate.proposed_option.pi_ref);
    const hasCompatibleAction = input.policy_package.compatible_actions.some(
      (action) => isRecord(action) && action.pi_type === "natural_language" && action.pi_ref === proposedPiRef,
    );
    if (!hasCompatibleAction) {
      return {
        gate: "blocked",
        reason: `trajectory_policy compatible_actions does not include natural_language pi_ref ${proposedPiRef}`,
      };
    }
    const expectedHash = computeNormalizedPolicyHash(input.policy_package);
    if (input.package_hash !== expectedHash) {
      return { gate: "blocked", reason: "trajectory_policy package_hash mismatch" };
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
    declaredEffects = [...input.policy_package.declared_effects];
    policyVersion = input.policy_package.version;
    nlBetaMeta = {
      package_hash: input.package_hash,
      policy_id: input.policy_package.policy_id,
      policy_version: input.policy_package.version,
      declared_effects: declaredEffects,
      candidate_id: candidate.candidate_id,
    };
  } else {
    if (input.policy_package !== undefined) {
      return { gate: "blocked", reason: "concrete_option candidate cannot accept trajectory policy_package" };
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
    // Also reject raw text digest of any individual narrative markdown file masquerading as package hash
    for (const file of files) {
      const rawText = Buffer.isBuffer(file.content) ? file.content.toString("utf8") : file.content;
      if (sha256Hex(rawText) === input.package_hash) {
        return { gate: "blocked", reason: "raw file content_hash cannot serve as implementation package_hash" };
      }
    }
    if (isRecord(candidate.task_signature) && isRecord(candidate.task_signature.applicable_scope)) {
      const scopeEffects = candidate.task_signature.applicable_scope.allowed_effects;
      if (Array.isArray(scopeEffects)) {
        declaredEffects = scopeEffects.filter((item): item is string => isNonEmptyString(item));
        const unauthorized = declaredEffects.filter((eff) => !allowedEffects.includes(eff));
        if (unauthorized.length > 0) {
          return {
            gate: "blocked",
            reason: `candidate allowed_effects exceed mandate: ${unauthorized.join(", ")}`,
          };
        }
      }
    }
  }

  // Enforce candidate package_hash immutability before reconciliation or replay
  if (isNonEmptyString(candidate.package_hash) && candidate.package_hash !== input.package_hash) {
    return {
      gate: "blocked",
      reason: `candidate ${candidate.candidate_id} package_hash is immutable (${candidate.package_hash}) and cannot be overwritten with ${input.package_hash}`,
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
      package_ref: candidate.package_ref,
      package_hash: input.package_hash,
      approval_ref: candidate.approval_ref,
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
  };
}

export interface SettleCapabilityInput {
  option_id: string;
  learning_run: LearningRun;
  arbiter: string;
  rationale?: string;
  source_episode_ids?: readonly string[];
  existing_conclusive_verdict_keys?: ReadonlySet<string>;
}

export async function settleCapability(input: SettleCapabilityInput): Promise<{
  gate: "pass" | "blocked";
  option_id: string;
  model_id?: string;
  status?: "settled";
  reused?: boolean;
  event_id?: string;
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

  // Enforce ADR 0.5.1 §6.2 native-real release validation
  const releaseCheck = validateLearningRunForRelease(input.learning_run, {
    source_episode_ids: input.source_episode_ids,
    existing_conclusive_verdict_keys: input.existing_conclusive_verdict_keys,
  });
  if (!releaseCheck.ok) {
    return { gate: "blocked", option_id: input.option_id, reason: `invalid LearningRun for settle: ${releaseCheck.errors.join("; ")}` };
  }
  if (input.learning_run.candidate.option.option_id !== option.option_id) {
    return { gate: "blocked", option_id: input.option_id, reason: "LearningRun candidate option_id does not match target option_id" };
  }
  if (input.learning_run.candidate.model.model_id !== model.model_id) {
    return { gate: "blocked", option_id: input.option_id, reason: "LearningRun candidate model_id does not match target model_id" };
  }
  if (input.learning_run.candidate_version !== option.lin_version) {
    return { gate: "blocked", option_id: input.option_id, reason: `LearningRun candidate_version (${input.learning_run.candidate_version}) does not match option version (${option.lin_version})` };
  }
  const modelSpec = isRecord(model.evidence_spec) ? model.evidence_spec : {};
  if (isNonEmptyString(modelSpec.candidate_id)) {
    if (input.learning_run.candidate_id !== modelSpec.candidate_id) {
      return { gate: "blocked", option_id: input.option_id, reason: `LearningRun candidate_id (${input.learning_run.candidate_id}) does not match registered candidate_id (${modelSpec.candidate_id})` };
    }
    const regCandidate = oneRow<ProceduralCandidateRow>(
      await client.getProceduralCandidateById(modelSpec.candidate_id),
    );
    if (!regCandidate || regCandidate.status !== "registered") {
      return { gate: "blocked", option_id: input.option_id, reason: `registered candidate ${modelSpec.candidate_id} not found or not registered` };
    }
    if (isNonEmptyString(modelSpec.approval_ref) && regCandidate.approval_ref !== modelSpec.approval_ref) {
      return { gate: "blocked", option_id: input.option_id, reason: "candidate approval_ref mismatch" };
    }
  }
  if (isNonEmptyString(modelSpec.approval_ref) && input.learning_run.candidate.approval_ref !== modelSpec.approval_ref) {
    return { gate: "blocked", option_id: input.option_id, reason: "LearningRun approval_ref does not match registered model approval_ref" };
  }

  // Verify actual native real STOMP option_event + option_outcome exist in mnestic
  const evidenceEventId = input.learning_run.outcome.independent_evidence_ref!;
  const [optEventRes, optOutcomeRes] = await Promise.all([
    client.getOptionEventById(evidenceEventId),
    client.getOptionOutcomeByOptionEventId(evidenceEventId),
  ]);
  const optEvent = oneRow<OptionEventRow>(optEventRes);
  const optOutcome = oneRow<OptionOutcomeRow>(optOutcomeRes);
  if (!optEvent || !optOutcome) {
    return {
      gate: "blocked",
      option_id: input.option_id,
      reason: `independent native STOMP option_event/outcome not found: ${evidenceEventId}`,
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

  const settleEventId = deterministicFactId("gov_settle", {
    option_id: option.option_id,
    learning_run_id: input.learning_run.learning_run_id,
    evidence_event_id: evidenceEventId,
  });
  const existingSettle = await client.getFactById(settleEventId);
  if (option.status === "settled" && model.status === "settled" && existingSettle.rows.length > 0) {
    return {
      gate: "pass",
      option_id: option.option_id,
      model_id: model.model_id,
      status: "settled",
      reused: true,
      event_id: settleEventId,
    };
  }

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
    },
    facts: existingSettle.rows.length > 0 ? [] : [settleFact],
  });

  return {
    gate: "pass",
    option_id: option.option_id,
    model_id: model.model_id,
    status: "settled",
    reused: false,
    event_id: settleEventId,
  };
}

export interface ActivateCapabilityReleaseInput {
  option_id: string;
  capability_key?: string;
  actor: string;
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
          ([k]) => !["package_hash", "candidate_id", "policy_id", "policy_version", "declared_effects"].includes(k),
        ),
      )
    : {};
  const cleanEvidenceSpec = Object.fromEntries(
    Object.entries(priorSpec).filter(
      ([k]) => !["candidate_id", "candidate_kind", "package_ref", "package_hash", "approval_ref", "policy_version", "declared_effects"].includes(k),
    ),
  );
  const candidateKind: CandidateKind = priorOption.pi_type === "natural_language" ? "trajectory_policy" : "concrete_option";
  const identified = await identifyProceduralCandidate({
    candidate_kind: candidateKind,
    source_kind: candidateKind === "trajectory_policy" ? "trajectory" : "skill",
    source_ref: `rollback:${priorOption.option_id}@${priorOption.lin_version}`,
    task_signature: {
      goal: priorSubtask.goal,
      capability_key: input.capability_key,
      rollback_from: priorOption.option_id,
    },
    proposed_subtask: priorSubtask,
    proposed_option: {
      ...priorOption,
      option_id: input.new_option_id,
      model_binding: input.new_model_id,
      lin_version: input.new_version,
      beta_success: cleanBeta,
      status: "probation",
      parent_option_id: priorOption.option_id,
      parent_version: priorOption.lin_version,
      origin_event_id: priorModel.j_records[0] ?? `rollback_${priorOption.option_id}`,
    },
    proposed_model: {
      ...priorModel,
      model_id: input.new_model_id,
      option_id: input.new_option_id,
      lin_version: input.new_version,
      achievable_probability: 0,
      calibration_history: [],
      prediction_error: 0,
      eps_source: "uncalibrated",
      status: "probation",
      j_records: [],
      evidence_spec: cleanEvidenceSpec,
    },
    package_ref: input.package_ref,
    evidence_mode: "real",
    namespace: input.namespace ?? "default",
    idempotency_key: input.idempotency_key,
  });
  if (identified.gate !== "pass") return { gate: "blocked", reason: identified.reason };

  const approved = await approveProceduralCandidate({
    candidate_id: identified.candidate_id,
    actor: input.actor,
    approval_ref: input.approval_ref,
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

  const identified = await identifyProceduralCandidate({
    candidate_kind: "trajectory_policy",
    source_kind: "trajectory",
    source_ref: `merge:${input.parent_packages.map((p) => `${p.policy_id}@${p.version}`).join("+")}`,
    task_signature: input.merged_package.trajectory_scope.task_signature,
    proposed_subtask: input.proposed_subtask,
    proposed_option: input.proposed_option,
    proposed_model: input.proposed_model,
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
