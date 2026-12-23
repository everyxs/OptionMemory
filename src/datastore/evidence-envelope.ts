/**
 * Stage A S7 evidence and unified-observation contracts (PR01B).
 *
 * Pure types, deterministic identities, and validators. Contains no I/O, no
 * database writes, no connector, and no classifier: PR03B implements those
 * against these contracts.
 */
import {
  CANDIDATE_SOURCE_KINDS,
  EVIDENCE_MODES,
  OPTION_FULFILLMENTS,
  canonicalJson,
  sha256Hex,
  type CandidateSourceKind,
  type ContractValidationResult,
  type EvidenceMode,
  type OptionFulfillment,
} from "../runtime/learning-contracts";

export const EVIDENCE_ENVELOPE_MAPPING_VERSION = "evidence-envelope-v0.1" as const;

export const SOURCE_KINDS = CANDIDATE_SOURCE_KINDS;
export type SourceKind = CandidateSourceKind;

export const ENVELOPE_VALIDATION_STATUSES = ["pending", "accepted", "blocked", "needs_review"] as const;
export type EnvelopeValidationStatus = (typeof ENVELOPE_VALIDATION_STATUSES)[number];

export const OBSERVATION_KINDS = [
  "instruction", "correction", "confirmation", "rejection", "activity", "outcome",
] as const;
export type ObservationKind = (typeof OBSERVATION_KINDS)[number];

export const OBSERVATION_ACTORS = ["user", "agent", "external"] as const;
export type ObservationActor = (typeof OBSERVATION_ACTORS)[number];

export const CONSENT_STATES = ["not_required", "required", "granted", "denied"] as const;
export type ConsentState = (typeof CONSENT_STATES)[number];

export const OBSERVATION_CLASSIFICATIONS = [
  "declarative", "procedural", "mixed", "unknown", "insufficient",
] as const;
export type ObservationClassificationKind = (typeof OBSERVATION_CLASSIFICATIONS)[number];

export const OBSERVATION_CLASSIFICATION_STATUSES = [
  "classified", "need_more_evidence", "verification_rejected",
] as const;
export type ObservationClassificationStatus = (typeof OBSERVATION_CLASSIFICATION_STATUSES)[number];

export interface TaskSignature {
  goal: string;
  input_schema: Record<string, unknown>;
  output_schema: Record<string, unknown>;
  applicable_scope: {
    project?: string;
    domain?: string;
    allowed_effects: string[];
  };
  premise_ids: string[];
}

export interface EvidenceEnvelope<T = unknown> {
  envelope_id: string;
  source_kind: SourceKind;
  source_ref: string;
  snapshot_ref: string | null;
  connector_version: string;
  mapping_version: typeof EVIDENCE_ENVELOPE_MAPPING_VERSION;
  namespace: string;
  /** null means the evidence cannot yet be grouped safely. Never guess it. */
  task_signature: TaskSignature | null;
  content_hash: string;
  package_hash: string | null;
  evidence_mode: EvidenceMode;
  observed_at: number;
  idempotency_key: string;
  payload: T;
  payload_ref: string | null;
  validation: {
    status: EnvelopeValidationStatus;
    reasons: string[];
  };
}

export interface ObservationPattern {
  observation_kind: ObservationKind;
  actor: ObservationActor;
  source_event_id: string;
  /** Required when personal=true; null for non-personal operational evidence. */
  principal_id: string | null;
  personal: boolean;
  consent: ConsentState;
  pattern: {
    kind: string;
    scope: string;
    value: unknown;
  };
  influenced_by_fact_ids: string[];
}

/** Each lane has its own candidate type and gate; mixed evidence never shares them. */
export type ObservationComponent =
  | {
      lane: "declarative";
      candidate_type: "fact_candidate";
      admission_gate: "s6_nu_gate";
      source_refs: string[];
    }
  | {
      lane: "procedural";
      candidate_type: "s1_candidate";
      admission_gate: "s1_registration";
      source_refs: string[];
    };

export interface ObservationClassification {
  classification: ObservationClassificationKind;
  classifier_version: string;
  /**
   * need_more_evidence: information is missing; a bounded clarification may follow.
   * verification_rejected: conclusive negative evidence; terminal, never a
   * clarification or retry request. Only the insufficient classification uses it.
   */
  status: ObservationClassificationStatus;
  source_refs: string[];
  components: ObservationComponent[];
  unmapped: string[];
}

export interface NormalizedObservation {
  observation: ObservationPattern | null;
  errors: string[];
  /** Paths only. Excluded values are never copied here. */
  unmapped: string[];
}

export interface ObservationPersistenceDecision {
  persist: boolean;
  transient_consent_prompt_allowed: boolean;
  reasons: string[];
}

const SENSITIVE_KEY_PATTERN =
  /(raw_payload|raw_observation|secret|password|token|credential|chain_of_thought|private_key|api_key)/i;
// Recognizes common credential formats only; it is not a general secret scanner.
const SECRET_VALUE_PATTERN =
  /\bBearer\s+\S+|\bsk-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----/;
const ABSOLUTE_LOCAL_PATH_PATTERN =
  /(?:^|[\s"'=:(]|file:\/\/)\/(?:home|Users|root|tmp|var|etc|private|Volumes|opt|srv|mnt)\/|(?:^|[\s"'=:(]|file:\/\/\/?)[A-Za-z]:(?:\\|\/(?!\/))/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isNonEmptyString);
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function isSensitiveString(value: unknown): boolean {
  return typeof value === "string" && (SECRET_VALUE_PATTERN.test(value) || ABSOLUTE_LOCAL_PATH_PATTERN.test(value));
}

function result(errors: string[]): ContractValidationResult {
  return { ok: errors.length === 0, errors };
}

function deriveId(prefix: string, input: unknown): string {
  return `${prefix}_${sha256Hex(canonicalJson(input)).slice(0, 24)}`;
}

/** Hash of the exact source content the connector read, not of the mapped payload. */
export function computeContentHash(content: string): string {
  return sha256Hex(content);
}

export function deriveEnvelopeIdempotencyKey(
  input: Pick<EvidenceEnvelope, "source_kind" | "source_ref" | "content_hash" | "namespace">,
): string {
  return sha256Hex(canonicalJson({
    source_kind: input.source_kind,
    source_ref: input.source_ref,
    content_hash: input.content_hash,
    namespace: input.namespace,
    mapping_version: EVIDENCE_ENVELOPE_MAPPING_VERSION,
  }));
}

export function deriveEnvelopeId(input: Pick<EvidenceEnvelope, "namespace" | "idempotency_key">): string {
  return deriveId("env", { namespace: input.namespace, idempotency_key: input.idempotency_key });
}

export type EvidenceEnvelopeInput<T> = Omit<
  EvidenceEnvelope<T>,
  "envelope_id" | "idempotency_key" | "mapping_version" | "package_hash" | "validation"
>;

/** Builds a pending envelope. package_hash stays null until registration. */
export function createEvidenceEnvelope<T>(input: EvidenceEnvelopeInput<T>): EvidenceEnvelope<T> {
  const idempotency_key = deriveEnvelopeIdempotencyKey(input);
  return {
    envelope_id: deriveEnvelopeId({ namespace: input.namespace, idempotency_key }),
    source_kind: input.source_kind,
    source_ref: input.source_ref,
    snapshot_ref: input.snapshot_ref,
    connector_version: input.connector_version,
    mapping_version: EVIDENCE_ENVELOPE_MAPPING_VERSION,
    namespace: input.namespace,
    task_signature: input.task_signature,
    content_hash: input.content_hash,
    package_hash: null,
    evidence_mode: input.evidence_mode,
    observed_at: input.observed_at,
    idempotency_key,
    payload: input.payload,
    payload_ref: input.payload_ref,
    validation: { status: "pending", reasons: [] },
  };
}

function validateTaskSignature(value: unknown, errors: string[]): void {
  if (value === null) return;
  if (!isRecord(value)) {
    errors.push("task_signature must be an object or null");
    return;
  }
  if (!isNonEmptyString(value.goal)) errors.push("task_signature.goal is required");
  if (!isRecord(value.input_schema)) errors.push("task_signature.input_schema must be an object");
  if (!isRecord(value.output_schema)) errors.push("task_signature.output_schema must be an object");
  if (!isRecord(value.applicable_scope) || !isStringArray(value.applicable_scope.allowed_effects)) {
    errors.push("task_signature.applicable_scope.allowed_effects must be a string array");
  }
  if (!isStringArray(value.premise_ids)) errors.push("task_signature.premise_ids must be a string array");
}

/** Unknown extra fields are tolerated and left raw; they never affect identity. */
export function validateEvidenceEnvelope(value: unknown): ContractValidationResult {
  if (!isRecord(value)) return result(["envelope must be an object"]);
  const errors: string[] = [];
  for (const field of ["source_ref", "connector_version", "namespace", "content_hash"] as const) {
    if (!isNonEmptyString(value[field])) errors.push(`${field} is required`);
  }
  for (const field of ["snapshot_ref", "package_hash", "payload_ref"] as const) {
    if (value[field] !== null && !isNonEmptyString(value[field])) {
      errors.push(`${field} must be null or a non-empty string`);
    }
  }
  for (const field of ["source_ref", "snapshot_ref", "payload_ref"] as const) {
    if (isSensitiveString(value[field])) errors.push(`${field} must not contain a secret or absolute local path`);
  }
  if (!isOneOf(SOURCE_KINDS, value.source_kind)) errors.push("invalid source_kind");
  if (!isOneOf(EVIDENCE_MODES, value.evidence_mode)) errors.push("invalid evidence_mode");
  if (value.mapping_version !== EVIDENCE_ENVELOPE_MAPPING_VERSION) errors.push("unsupported mapping_version");
  if (!Number.isFinite(value.observed_at)) errors.push("observed_at must be a finite number");
  if (!("payload" in value)) errors.push("payload is required");
  validateTaskSignature(value.task_signature, errors);

  const validation = value.validation;
  if (
    !isRecord(validation)
    || !isOneOf(ENVELOPE_VALIDATION_STATUSES, validation.status)
    || !isStringArray(validation.reasons)
  ) {
    errors.push("validation requires a known status and string reasons");
  } else if (validation.status === "accepted" && isRecord(value.payload) && "trigger_version" in value.payload) {
    const trigger = validateStepTrigger(value.payload);
    if (!trigger.ok) errors.push(`step trigger cannot be accepted: ${trigger.errors.join(", ")}`);
  } else if (
    validation.status === "accepted"
    && isRecord(value.payload)
    && OBSERVATION_FIELDS.some((field) => field in (value.payload as Record<string, unknown>))
  ) {
    // Any observation-shaped payload is treated as an observation, so omitting
    // observation_kind cannot route around the normalization check.
    // Acceptance requires the normalized form: raw input must go through
    // normalizeObservationPattern() first. Only paths are reported, never values.
    const normalized = normalizeObservationPattern(value.payload);
    if (normalized.unmapped.length > 0) {
      errors.push(`observation cannot be accepted with unmapped fields: ${normalized.unmapped.join(", ")}`);
    } else if (normalized.observation && canonicalJson(normalized.observation) !== canonicalJson(value.payload)) {
      errors.push("observation cannot be accepted: payload is not in normalized form");
    }
    const { persist, reasons } = evaluateObservationPersistence(value.payload);
    if (!persist) errors.push(`observation cannot be accepted: ${reasons.join(", ")}`);
  }
  if (isRecord(validation) && validation.status === "accepted") {
    // Backstop for every accepted payload shape: no secret, absolute local path,
    // or sensitive key may remain anywhere in it. Only paths are reported.
    const sensitive = findSensitivePaths(value.payload, "payload");
    if (sensitive.length > 0) {
      errors.push(`payload cannot be accepted with sensitive fields: ${sensitive.join(", ")}`);
    }
  }

  if (errors.length === 0) {
    const envelope = value as unknown as EvidenceEnvelope;
    if (envelope.idempotency_key !== deriveEnvelopeIdempotencyKey(envelope)) {
      errors.push("idempotency_key does not match envelope contents");
    }
    if (envelope.envelope_id !== deriveEnvelopeId(envelope)) {
      errors.push("envelope_id does not match envelope contents");
    }
  }
  return result(errors);
}

/**
 * Compares an incoming envelope with the stored one. A replay may differ only in
 * observation time and validation state; any other difference under the same
 * identity is a conflict, so a replay can never relabel the evidence mode.
 */
export function compareEnvelopeReplay(
  existing: EvidenceEnvelope,
  incoming: EvidenceEnvelope,
): "new" | "reused" | "conflict" {
  if (existing.envelope_id !== incoming.envelope_id) return "new";
  const comparable = ({ observed_at: _observedAt, validation: _validation, ...rest }: EvidenceEnvelope) =>
    canonicalJson(rest);
  return comparable(existing) === comparable(incoming) ? "reused" : "conflict";
}

export function validateObservationPattern(value: unknown): ContractValidationResult {
  if (!isRecord(value)) return result(["observation must be an object"]);
  const errors: string[] = [];
  if (!isOneOf(OBSERVATION_KINDS, value.observation_kind)) errors.push("invalid observation_kind");
  if (!isOneOf(OBSERVATION_ACTORS, value.actor)) errors.push("invalid actor");
  if (!isOneOf(CONSENT_STATES, value.consent)) errors.push("invalid consent");
  if (!isNonEmptyString(value.source_event_id)) errors.push("source_event_id is required");
  else if (isSensitiveString(value.source_event_id)) errors.push("source_event_id must not contain sensitive text");
  if (!isStringArray(value.influenced_by_fact_ids)) errors.push("influenced_by_fact_ids must be a string array");
  else if (value.influenced_by_fact_ids.some(isSensitiveString)) {
    errors.push("influenced_by_fact_ids must not contain sensitive text");
  }
  if (isSensitiveString(value.principal_id)) errors.push("principal_id must not contain sensitive text");
  if (typeof value.personal !== "boolean") {
    errors.push("personal must be a boolean");
  } else if (value.personal) {
    if (!isNonEmptyString(value.principal_id)) errors.push("principal_id is required when personal=true");
    if (value.consent === "not_required") errors.push("consent=not_required is invalid when personal=true");
  } else {
    if (value.principal_id !== null) errors.push("principal_id must be null when personal=false");
    if (value.consent !== "not_required") errors.push("consent must be not_required when personal=false");
  }
  const pattern = value.pattern;
  if (!isRecord(pattern) || !("value" in pattern)) {
    errors.push("pattern requires kind, scope, and value");
  } else {
    for (const field of ["kind", "scope"] as const) {
      if (!isNonEmptyString(pattern[field])) errors.push(`pattern.${field} is required`);
      else if (isSensitiveString(pattern[field])) errors.push(`pattern.${field} must not contain sensitive text`);
    }
  }
  return result(errors);
}

function excludeSensitive(value: unknown, path: string, unmapped: string[]): unknown {
  if (Array.isArray(value)) {
    return value.flatMap((entry, index) => {
      const entryPath = `${path}[${index}]`;
      if (isSensitiveString(entry)) {
        unmapped.push(entryPath);
        return [];
      }
      return [excludeSensitive(entry, entryPath, unmapped)];
    });
  }
  if (isRecord(value)) {
    const clean: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      const entryPath = `${path}.${key}`;
      if (SENSITIVE_KEY_PATTERN.test(key) || isSensitiveString(entry)) unmapped.push(entryPath);
      else clean[key] = excludeSensitive(entry, entryPath, unmapped);
    }
    return clean;
  }
  return value;
}

/** Paths of sensitive keys and values anywhere in a value; never the values. */
function findSensitivePaths(value: unknown, path: string): string[] {
  if (isSensitiveString(value)) return [path];
  const found: string[] = [];
  excludeSensitive(value, path, found);
  return found;
}

const OBSERVATION_FIELDS = [
  "observation_kind", "actor", "source_event_id", "principal_id", "personal", "consent", "pattern",
  "influenced_by_fact_ids",
];
const PATTERN_FIELDS = ["kind", "scope", "value"];

/**
 * Reduces a raw observation to the contract fields. Unsupported and sensitive
 * fields are dropped and reported by path. Missing provenance is an error, and
 * missing consent becomes "required" for personal evidence; nothing is guessed.
 */
export function normalizeObservationPattern(raw: unknown): NormalizedObservation {
  if (!isRecord(raw)) return { observation: null, errors: ["observation must be an object"], unmapped: [] };
  const unmapped = Object.keys(raw).filter((key) => !OBSERVATION_FIELDS.includes(key));
  let pattern = raw.pattern;
  if (isRecord(pattern)) {
    unmapped.push(...Object.keys(pattern).filter((key) => !PATTERN_FIELDS.includes(key)).map((key) => `pattern.${key}`));
    const clean: Record<string, unknown> = { kind: pattern.kind, scope: pattern.scope };
    if ("value" in pattern) {
      if (isSensitiveString(pattern.value)) {
        unmapped.push("pattern.value");
        clean.value = null;
      } else {
        clean.value = excludeSensitive(pattern.value, "pattern.value", unmapped);
      }
    }
    pattern = clean;
  }
  const observation = {
    observation_kind: raw.observation_kind,
    actor: raw.actor,
    source_event_id: raw.source_event_id,
    principal_id: raw.principal_id ?? null,
    personal: raw.personal,
    consent: raw.consent ?? (raw.personal === true ? "required" : raw.consent),
    pattern,
    influenced_by_fact_ids: raw.influenced_by_fact_ids,
  };
  const { ok, errors } = validateObservationPattern(observation);
  return { observation: ok ? (observation as ObservationPattern) : null, errors, unmapped };
}

/**
 * Decides whether an observation, its candidates, or its raw payload may be
 * stored. Fails closed. Denied consent is not prompted for again.
 */
export function evaluateObservationPersistence(observation: unknown): ObservationPersistenceDecision {
  const { ok, errors } = validateObservationPattern(observation);
  if (!ok) return { persist: false, transient_consent_prompt_allowed: false, reasons: errors };
  const { personal, consent } = observation as ObservationPattern;
  if (!personal || consent === "granted") {
    return { persist: true, transient_consent_prompt_allowed: false, reasons: [] };
  }
  return {
    persist: false,
    transient_consent_prompt_allowed: consent === "required",
    reasons: [`personal_consent_${consent}`],
  };
}

/**
 * Stable identity of what an observation is about, so a correction (new source
 * event, new value) resolves to the same target. Returns null when the pattern
 * names no subject; the target is then unknown and must not be guessed.
 */
export function deriveObservationTargetId(namespace: string, observation: ObservationPattern): string | null {
  const { kind, scope, value } = observation.pattern;
  if (!isRecord(value) || !isNonEmptyString(value.subject)) return null;
  return deriveId("target", {
    namespace,
    principal_id: observation.principal_id,
    kind,
    scope,
    subject: value.subject,
  });
}

/**
 * Only a valid, accepted envelope of native real evidence can independently
 * confirm a target. Sidecar (replayed or imported) and simulated evidence, agent
 * output, and feedback influenced by the target never do.
 */
export function isIndependentConfirmation(
  envelope: EvidenceEnvelope<ObservationPattern>,
  target: { fact_ids: readonly string[]; source_event_ids: readonly string[] },
): boolean {
  if (envelope.evidence_mode !== "real" || envelope.validation?.status !== "accepted") return false;
  if (!validateEvidenceEnvelope(envelope).ok) return false;
  const observation = envelope.payload;
  return observation.observation_kind === "confirmation"
    && observation.actor !== "agent"
    && evaluateObservationPersistence(observation).persist
    && !target.source_event_ids.includes(observation.source_event_id)
    && !observation.influenced_by_fact_ids.some((id) => target.fact_ids.includes(id));
}

const CLASSIFICATION_FIELDS = [
  "classification", "classifier_version", "status", "source_refs", "components", "unmapped",
];
const COMPONENT_FIELDS = ["lane", "candidate_type", "admission_gate", "source_refs"];
const LANE_CONTRACT = {
  declarative: { candidate_type: "fact_candidate", admission_gate: "s6_nu_gate" },
  procedural: { candidate_type: "s1_candidate", admission_gate: "s1_registration" },
} as const;
const EXPECTED_LANES: Record<ObservationClassificationKind, string> = {
  declarative: "declarative",
  procedural: "procedural",
  mixed: "declarative,procedural",
  unknown: "",
  insufficient: "",
};

/** Rejects extra fields, so invented confidence, rationale, or authority cannot pass. */
export function validateObservationClassification(value: unknown): ContractValidationResult {
  if (!isRecord(value)) return result(["classification must be an object"]);
  const errors = Object.keys(value)
    .filter((key) => !CLASSIFICATION_FIELDS.includes(key))
    .map((key) => `unsupported classification field: ${key}`);
  if (!isNonEmptyString(value.classifier_version)) errors.push("classifier_version is required");
  if (!isStringArray(value.unmapped)) errors.push("unmapped must be a string array");
  const sourceRefs = isStringArray(value.source_refs) ? value.source_refs : [];
  if (sourceRefs.length === 0) errors.push("source_refs must be a non-empty string array");
  if (!Array.isArray(value.components)) return result([...errors, "components must be an array"]);

  const lanes = new Set<string>();
  const refsByLane: Record<string, string[]> = { declarative: [], procedural: [] };
  value.components.forEach((component: unknown, index) => {
    const label = `components[${index}]`;
    if (!isRecord(component) || !isOneOf(["declarative", "procedural"] as const, component.lane)) {
      errors.push(`${label}.lane is invalid`);
      return;
    }
    const contract = LANE_CONTRACT[component.lane];
    if (component.candidate_type !== contract.candidate_type || component.admission_gate !== contract.admission_gate) {
      errors.push(`${label} must use the ${component.lane} candidate type and gate`);
    }
    for (const key of Object.keys(component)) {
      if (!COMPONENT_FIELDS.includes(key)) errors.push(`unsupported ${label} field: ${key}`);
    }
    const refs = isStringArray(component.source_refs) ? component.source_refs : [];
    if (refs.length === 0 || refs.some((ref) => !sourceRefs.includes(ref))) {
      errors.push(`${label}.source_refs must reference classified sources`);
    }
    lanes.add(component.lane);
    refsByLane[component.lane]!.push(...refs);
  });

  if (!isOneOf(OBSERVATION_CLASSIFICATIONS, value.classification)) {
    errors.push("invalid classification");
    return result(errors);
  }
  if ([...lanes].sort().join() !== EXPECTED_LANES[value.classification]) {
    errors.push(`components do not match classification=${value.classification}`);
  }
  if (
    value.classification === "mixed"
    && !refsByLane.declarative!.some((ref) => refsByLane.procedural!.includes(ref))
  ) {
    errors.push("mixed components must share a source ref");
  }
  const allowedStatuses: readonly string[] = EXPECTED_LANES[value.classification]
    ? ["classified"]
    : value.classification === "insufficient"
      ? ["need_more_evidence", "verification_rejected"]
      : ["need_more_evidence"];
  if (!allowedStatuses.includes(value.status as string)) errors.push(`status must be ${allowedStatuses.join(" or ")}`);
  return result(errors);
}

/**
 * True only when information is missing. A rejected verification is final
 * negative evidence and never starts a clarification prompt or a retry.
 */
export function isClarificationEligible(classification: Pick<ObservationClassification, "status">): boolean {
  return classification.status === "need_more_evidence";
}

/** A materially changed candidate has a new candidate_id and therefore a new prompt. */
export function derivePromptId(input: {
  candidate_id: string;
  prompt_kind: string;
  principal_id: string | null;
}): string {
  return deriveId("prompt", {
    candidate_id: input.candidate_id,
    prompt_kind: input.prompt_kind,
    principal_id: input.principal_id,
  });
}

export type PromptResponse = "confirmed" | "dismissed" | "rejected";

/** A response is evidence or approval input only; every applicable gate still runs. */
export function interpretPromptResponse(response: PromptResponse): {
  is_confirmation: boolean;
  suppress_repeat: true;
  grants_authority: false;
} {
  return { is_confirmation: response === "confirmed", suppress_repeat: true, grants_authority: false };
}

export const STEP_TRIGGER_VERSION = "step-trigger-v0.1" as const;

/** Run completion or stopping is deliberately absent: it is a boundary, not evidence of an outcome. */
export const STEP_TRIGGER_KINDS = [
  "verified_output", "state_change", "explicit_error", "no_progress", "terminal_feedback", "user_feedback",
] as const;
export type StepTriggerKind = (typeof STEP_TRIGGER_KINDS)[number];

/**
 * Envelope payload marking an extraction opportunity, never a candidate or a
 * verdict. Namespace, evidence mode, and idempotency come from the envelope.
 * Feedback is referenced, not copied; its consent lives on its ObservationPattern.
 */
export interface StepTrigger {
  trigger_version: typeof STEP_TRIGGER_VERSION;
  trigger_kind: StepTriggerKind;
  source_event_id: string;
  source_episode_id: string;
  fulfillment: OptionFulfillment;
  option_id: string;
  pi_ref: string;
  /** Exact implementation or policy version. */
  procedure_version: string;
  /** null when the state was not captured. */
  pre_state_hash: string | null;
  post_state_hash: string | null;
  /** Consecutive complete state hashes; required for no_progress. */
  repeated_state_hashes: string[];
  output_ref: string | null;
  error_code: string | null;
  feedback_ref: string | null;
  evidence_refs: string[];
}

const STEP_TRIGGER_REQUIRED_FIELDS = [
  "source_event_id", "source_episode_id", "option_id", "pi_ref", "procedure_version",
];
const STEP_TRIGGER_NULLABLE_FIELDS = [
  "pre_state_hash", "post_state_hash", "output_ref", "error_code", "feedback_ref",
];
const STEP_TRIGGER_LIST_FIELDS = ["repeated_state_hashes", "evidence_refs"];

/** Rejects extra fields, so verdicts, candidates, and hidden reasoning cannot pass. */
export function validateStepTrigger(value: unknown): ContractValidationResult {
  if (!isRecord(value)) return result(["step trigger must be an object"]);
  const errors = unsupportedFields(value, [
    "trigger_version", "trigger_kind", "fulfillment",
    ...STEP_TRIGGER_REQUIRED_FIELDS, ...STEP_TRIGGER_NULLABLE_FIELDS, ...STEP_TRIGGER_LIST_FIELDS,
  ]);
  if (value.trigger_version !== STEP_TRIGGER_VERSION) errors.push("unsupported trigger_version");
  if (!isOneOf(STEP_TRIGGER_KINDS, value.trigger_kind)) errors.push("invalid trigger_kind");
  if (!isOneOf(OPTION_FULFILLMENTS, value.fulfillment)) errors.push("invalid fulfillment");
  checkSafeStrings(value, STEP_TRIGGER_REQUIRED_FIELDS, STEP_TRIGGER_NULLABLE_FIELDS, errors);
  for (const field of STEP_TRIGGER_LIST_FIELDS) checkSafeStringList(value[field], field, errors);

  const { pre_state_hash: pre, post_state_hash: post, repeated_state_hashes: repeated } = value;
  switch (value.trigger_kind) {
    case "verified_output":
      if (value.output_ref === null) errors.push("verified_output requires output_ref");
      if (isStringArray(value.evidence_refs) && value.evidence_refs.length === 0) {
        errors.push("verified_output requires evidence_refs");
      }
      break;
    case "state_change":
      if (pre === null || post === null || pre === post) errors.push("state_change requires two different state hashes");
      break;
    case "explicit_error":
      if (value.error_code === null) errors.push("explicit_error requires error_code");
      break;
    case "no_progress":
      if (!isStringArray(repeated) || repeated.length < 2 || new Set(repeated).size !== 1) {
        errors.push("no_progress requires at least two identical state hashes");
      }
      break;
    case "terminal_feedback":
    case "user_feedback":
      if (value.feedback_ref === null) errors.push(`${value.trigger_kind} requires feedback_ref`);
      break;
  }
  return result(errors);
}

export const APPROVAL_KINDS = ["operator", "policy_auto"] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export const AUTHORITY_TRANSITIONS = [
  "declarative_admission", "approval_registration", "probation_execution", "settlement_release",
] as const;
export type AuthorityTransition = (typeof AUTHORITY_TRANSITIONS)[number];

export interface AuthorityBudget {
  unit: string;
  limit: number;
}

/** What one transition covers. Declarative admission has no package or procedure family. */
export interface AuthorityScope {
  transition: AuthorityTransition;
  candidate_id: string;
  candidate_version: string;
  package_hash: string | null;
  namespace: string;
  principal_id: string | null;
  task_family: string;
  procedure_family: string | null;
  effects: string[];
  /** null means unknown, never unlimited. */
  budget: AuthorityBudget | null;
}

/**
 * Sanitized reference to host approval evidence. S7 transports it; Line 1 and
 * the host resolve it and decide whether it is genuine.
 */
export interface AuthorityEvidenceReference extends AuthorityScope {
  approval_kind: ApprovalKind;
  evidence_ref: string;
  actor_ref: string;
  /** Both required for policy_auto, both null for operator. */
  policy_id: string | null;
  policy_version: string | null;
}

/** Sanitized reference to an operator-authorized standing policy. */
export interface StandingPolicyReference {
  policy_id: string;
  policy_version: string;
  issuer_ref: string;
  namespace: string;
  principal_id: string | null;
  task_family: string;
  procedure_family: string | null;
  allowed_effects: string[];
  budget: AuthorityBudget | null;
  permitted_transitions: AuthorityTransition[];
  expires_at: number;
  revoked_at: number | null;
}

export interface AuthorityRequest extends AuthorityScope {
  conflict_refs: string[];
}

const HOST_REF_PATTERN = /^[a-z][a-z0-9_+.-]*:\/\/\S+$/i;
const SCOPE_REQUIRED_FIELDS = ["candidate_id", "candidate_version", "namespace", "task_family"];
const SCOPE_NULLABLE_FIELDS = ["package_hash", "principal_id", "procedure_family"];
const SCOPE_FIELDS = [...SCOPE_REQUIRED_FIELDS, ...SCOPE_NULLABLE_FIELDS, "transition", "effects", "budget"];

function unsupportedFields(value: Record<string, unknown>, allowed: readonly string[]): string[] {
  return Object.keys(value).filter((key) => !allowed.includes(key)).map((key) => `unsupported field: ${key}`);
}

function checkSafeStrings(
  value: Record<string, unknown>,
  required: readonly string[],
  nullable: readonly string[],
  errors: string[],
): void {
  for (const field of [...required, ...nullable]) {
    const entry = value[field];
    if (entry === null && nullable.includes(field)) continue;
    if (!isNonEmptyString(entry)) errors.push(`${field} must be a non-empty string${nullable.includes(field) ? " or null" : ""}`);
    else if (isSensitiveString(entry)) errors.push(`${field} must not contain a secret or absolute local path`);
  }
}

function checkSafeStringList(value: unknown, field: string, errors: string[]): void {
  if (!isStringArray(value)) errors.push(`${field} must be a string array`);
  else if (value.some(isSensitiveString)) errors.push(`${field} must not contain a secret or absolute local path`);
}

function checkHostRef(value: unknown, field: string, errors: string[]): void {
  if (typeof value !== "string" || !HOST_REF_PATTERN.test(value)) errors.push(`${field} must be a host reference`);
}

function checkBudget(value: unknown, errors: string[]): void {
  if (value === null) return;
  if (
    !isRecord(value) || !isNonEmptyString(value.unit) || !Number.isFinite(value.limit) || (value.limit as number) < 0
    || Object.keys(value).length !== 2
  ) {
    errors.push("budget must be null or a unit with a finite non-negative limit");
  }
}

function checkAuthorityScope(value: Record<string, unknown>, errors: string[]): void {
  checkSafeStrings(value, SCOPE_REQUIRED_FIELDS, SCOPE_NULLABLE_FIELDS, errors);
  checkSafeStringList(value.effects, "effects", errors);
  checkBudget(value.budget, errors);
  if (!isOneOf(AUTHORITY_TRANSITIONS, value.transition)) {
    errors.push("invalid transition");
    return;
  }
  const declarative = value.transition === "declarative_admission";
  for (const field of ["package_hash", "procedure_family"] as const) {
    if (declarative !== (value[field] === null)) {
      errors.push(`${field} must be ${declarative ? "null" : "set"} for ${value.transition}`);
    }
  }
}

/** Checks shape only. A well-formed reference is not proof of approval. */
export function validateAuthorityEvidenceReference(value: unknown): ContractValidationResult {
  if (!isRecord(value)) return result(["authority evidence must be an object"]);
  const errors = unsupportedFields(value, [
    ...SCOPE_FIELDS, "approval_kind", "evidence_ref", "actor_ref", "policy_id", "policy_version",
  ]);
  checkAuthorityScope(value, errors);
  checkSafeStrings(value, ["evidence_ref", "actor_ref"], ["policy_id", "policy_version"], errors);
  checkHostRef(value.evidence_ref, "evidence_ref", errors);
  checkHostRef(value.actor_ref, "actor_ref", errors);
  if (!isOneOf(APPROVAL_KINDS, value.approval_kind)) {
    errors.push("invalid approval_kind");
  } else {
    const operator = value.approval_kind === "operator";
    if (operator !== (value.policy_id === null) || operator !== (value.policy_version === null)) {
      errors.push("policy_id and policy_version are required for policy_auto and null for operator");
    }
  }
  return result(errors);
}

export function validateStandingPolicyReference(value: unknown): ContractValidationResult {
  if (!isRecord(value)) return result(["standing policy must be an object"]);
  const required = ["policy_id", "policy_version", "issuer_ref", "namespace", "task_family"];
  const nullable = ["principal_id", "procedure_family"];
  const errors = unsupportedFields(value, [
    ...required, ...nullable, "allowed_effects", "budget", "permitted_transitions", "expires_at", "revoked_at",
  ]);
  checkSafeStrings(value, required, nullable, errors);
  checkHostRef(value.issuer_ref, "issuer_ref", errors);
  checkSafeStringList(value.allowed_effects, "allowed_effects", errors);
  checkBudget(value.budget, errors);
  if (
    !Array.isArray(value.permitted_transitions)
    || !value.permitted_transitions.every((entry) => isOneOf(AUTHORITY_TRANSITIONS, entry))
  ) {
    errors.push("permitted_transitions must list known transitions");
  }
  if (!Number.isFinite(value.expires_at)) errors.push("expires_at must be a finite number");
  if (value.revoked_at !== null && !Number.isFinite(value.revoked_at)) {
    errors.push("revoked_at must be null or a finite number");
  }
  return result(errors);
}

function limitDiscrepancies(
  prefix: "" | "policy_",
  request: AuthorityRequest,
  effects: readonly string[],
  budget: AuthorityBudget | null,
): string[] {
  const codes: string[] = [];
  if (request.effects.some((effect) => !effects.includes(effect))) codes.push(`${prefix}effects_exceeded`);
  if (request.transition === "declarative_admission") return codes;
  if (request.budget === null || budget === null) codes.push(`${prefix}budget_unknown`);
  else if (request.budget.unit !== budget.unit || request.budget.limit > budget.limit) codes.push(`${prefix}budget_exceeded`);
  return codes;
}

/**
 * Lists where the references disagree with the requested transition. An empty
 * list is not an approval: the host must still resolve the evidence, and every
 * applicable gate still runs. Never grants authority.
 */
export function findAuthorityDiscrepancies(input: {
  evidence: unknown;
  standing_policy: unknown;
  request: AuthorityRequest;
  evaluated_at: number;
}): { discrepancies: string[]; grants_authority: false } {
  const report = (...discrepancies: string[]) => ({ discrepancies, grants_authority: false as const });
  const { request, evaluated_at } = input;
  const { conflict_refs, ...scope } = request;
  const requestErrors = unsupportedFields(scope, SCOPE_FIELDS);
  checkAuthorityScope(scope, requestErrors);
  if (requestErrors.length > 0 || !isStringArray(conflict_refs)) return report("request_invalid");
  if (!Number.isFinite(evaluated_at)) return report("evaluated_at_invalid");
  if (!validateAuthorityEvidenceReference(input.evidence).ok) return report("evidence_invalid");

  const evidence = input.evidence as AuthorityEvidenceReference;
  const codes: string[] = [];
  for (const field of [
    "transition", "candidate_id", "candidate_version", "package_hash", "namespace", "principal_id", "task_family",
    "procedure_family",
  ] as const) {
    if (evidence[field] !== request[field]) codes.push(`${field}_mismatch`);
  }
  codes.push(...limitDiscrepancies("", request, evidence.effects, evidence.budget));
  if (conflict_refs.length > 0) codes.push("unresolved_conflict");
  if (evidence.approval_kind === "operator") return report(...codes);

  if (input.standing_policy === null || input.standing_policy === undefined) return report(...codes, "policy_missing");
  if (!validateStandingPolicyReference(input.standing_policy).ok) return report(...codes, "policy_invalid");
  const policy = input.standing_policy as StandingPolicyReference;
  for (const field of ["policy_id", "policy_version"] as const) {
    if (evidence[field] !== policy[field]) codes.push(`${field}_mismatch`);
  }
  if (policy.expires_at <= evaluated_at) codes.push("policy_expired");
  if (policy.revoked_at !== null) codes.push("policy_revoked");
  if (!policy.permitted_transitions.includes(request.transition)) codes.push("policy_transition_not_permitted");
  if (policy.namespace !== request.namespace) codes.push("policy_namespace_not_covered");
  if (policy.principal_id !== request.principal_id) codes.push("policy_principal_not_covered");
  if (policy.task_family !== request.task_family) codes.push("policy_task_family_not_covered");
  if (policy.procedure_family !== request.procedure_family) codes.push("policy_procedure_family_not_covered");
  codes.push(...limitDiscrepancies("policy_", request, policy.allowed_effects, policy.budget));
  return report(...codes);
}
