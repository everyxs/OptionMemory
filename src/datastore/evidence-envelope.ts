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
  canonicalJson,
  sha256Hex,
  type CandidateSourceKind,
  type ContractValidationResult,
  type EvidenceMode,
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
  status: "classified" | "need_more_evidence";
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
  } else if (validation.status === "accepted" && isRecord(value.payload) && "observation_kind" in value.payload) {
    const { persist, reasons } = evaluateObservationPersistence(value.payload);
    if (!persist) errors.push(`observation cannot be accepted: ${reasons.join(", ")}`);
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
  if (!isStringArray(value.influenced_by_fact_ids)) errors.push("influenced_by_fact_ids must be a string array");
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

/** Agent output, replayed evidence, and feedback influenced by the target never confirm it. */
export function isIndependentConfirmation(
  observation: ObservationPattern,
  target: { fact_ids: readonly string[]; source_event_ids: readonly string[] },
): boolean {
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
  const expectedStatus = EXPECTED_LANES[value.classification] ? "classified" : "need_more_evidence";
  if (value.status !== expectedStatus) errors.push(`status must be ${expectedStatus}`);
  return result(errors);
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
