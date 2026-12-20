import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  compareEnvelopeReplay,
  computeContentHash,
  createEvidenceEnvelope,
  deriveObservationTargetId,
  derivePromptId,
  evaluateObservationPersistence,
  interpretPromptResponse,
  isIndependentConfirmation,
  normalizeObservationPattern,
  validateEvidenceEnvelope,
  validateObservationClassification,
  type ObservationPattern,
} from "../src/datastore/evidence-envelope";
import {
  canonicalJson,
  deriveCandidateId,
  validateLearningRunIndependence,
  type LearningRun,
} from "../src/runtime/learning-contracts";

const ROOT = join(__dirname, "fixtures", "stage-a");
const readJson = (name: string) => JSON.parse(readFileSync(join(ROOT, `${name}.json`), "utf8"));
const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value));

const OBSERVATION_FIXTURES = [
  "alpha", "beta", "duplicate", "mixed", "unknown", "insufficient", "rejected",
  "personal-denied", "personal-granted", "assertion", "correction", "simulated", "sensitive",
] as const;

function load(name: string) {
  const fixture = readJson(name);
  const normalized = normalizeObservationPattern(fixture.input.payload);
  expect(normalized.errors).toEqual([]);
  const observation = normalized.observation!;
  const envelope = createEvidenceEnvelope({
    ...fixture.input,
    content_hash: computeContentHash(canonicalJson(fixture.input.payload)),
    payload: observation,
  });
  return { fixture, observation, envelope, unmapped: normalized.unmapped };
}

function candidateId(name: string, overrides: { namespace?: string; principal_id?: string } = {}) {
  const { envelope, observation } = load(name);
  return deriveCandidateId({
    namespace: overrides.namespace ?? envelope.namespace,
    principal_id: overrides.principal_id ?? observation.principal_id,
    idempotency_key: envelope.idempotency_key,
  });
}

describe("PR01B S7 envelope and S8 independence contracts", () => {
  it.each([
    ["markdown", "note.md"],
    ["skill", "example-skill/SKILL.md"],
    ["csv", "rows.csv"],
    ["jsonl", "rows.jsonl"],
    ["trajectory", "trajectory.json"],
  ] as const)("S7-01: round-trips a %s envelope and keeps unknown fields out of its identity", (source_kind, file) => {
    const content = readFileSync(join(ROOT, "sources", file), "utf8");
    const input = {
      source_kind,
      source_ref: `fixture://sources/${file}`,
      snapshot_ref: null,
      connector_version: "fixture-v0.1",
      namespace: "fixture-project",
      task_signature: null,
      content_hash: computeContentHash(content),
      evidence_mode: "sidecar" as const,
      observed_at: 1764000000,
      payload: { content, vendor_extension: null },
      payload_ref: null,
    };
    const envelope = createEvidenceEnvelope(input);
    expect(validateEvidenceEnvelope(envelope)).toEqual({ ok: true, errors: [] });
    expect(clone(envelope)).toEqual(envelope);
    expect(envelope.task_signature).toBeNull();
    expect(envelope.package_hash).toBeNull();
    expect(envelope.validation).toEqual({ status: "pending", reasons: [] });

    const extended = { ...clone(envelope), vendor_field: { raw: "kept" }, vendor_null: null };
    expect(validateEvidenceEnvelope(extended)).toEqual({ ok: true, errors: [] });
    expect(clone(extended).vendor_field).toEqual({ raw: "kept" });
    expect(createEvidenceEnvelope({ ...input, payload: { content, another: 1 } }).envelope_id).toBe(envelope.envelope_id);
    expect(createEvidenceEnvelope({ ...input, content_hash: computeContentHash(`${content}changed`) }).envelope_id)
      .not.toBe(envelope.envelope_id);
  });

  it("S7-01: rejects tampered identity, guessed signatures and malformed envelopes", () => {
    const { envelope } = load("alpha");
    for (const change of [
      { envelope_id: "env_forged" },
      { namespace: "other-project" },
      { task_signature: { goal: "guess" } },
      { task_signature: undefined },
      { evidence_mode: "imported" },
      { source_kind: "html" },
      { source_ref: "/home/example/note.md" },
      { observed_at: Number.NaN },
      { validation: { status: "approved", reasons: [] } },
    ]) {
      expect(validateEvidenceEnvelope({ ...envelope, ...change }).ok, JSON.stringify(change)).toBe(false);
    }
    expect(validateEvidenceEnvelope(null).ok).toBe(false);
  });

  it("S8-01: rejects overlap between learning and held-out evidence", () => {
    const learning = ["alpha", "beta"].map((name) => load(name).envelope.envelope_id);
    const sources = ["alpha", "beta"].map((name) => readJson(name).input.payload.pattern.value.episode_id);
    const heldOut = ["gamma-heldout", "delta-heldout"].map((name) => readJson(name).episode);
    const run: LearningRun = {
      learning_run_id: "lr_fixture",
      candidate_id: "cand_fixture",
      candidate_version: "v1",
      evaluation_episode_id: heldOut[0].episode_id,
      candidate: {
        candidate_kind: "concrete_option",
        subtask: { subtask_id: "sub_1" },
        option: { option_id: "opt_1", pi_type: "code", subtask_binding: "sub_1", model_binding: "model_1" },
        model: { model_id: "model_1", option_id: "opt_1" },
        premise_ids: [],
        package_ref: "pkg://markdown-note@v1",
        approval_ref: null,
      } as unknown as LearningRun["candidate"],
      baseline_id: "fixture-baseline",
      learning_evidence_mode: "sidecar",
      evaluation_evidence_mode: "real",
      learning_evidence_refs: learning,
      held_out_evidence_refs: heldOut.map((episode) => episode.evidence_ref),
      audits: [],
      expected_transition: null,
      observed_transition: null,
      outcome: { status: "need_more_evidence", independent_evidence_ref: null, generator_score: null },
    };
    const context = { source_episode_ids: sources };
    expect(validateLearningRunIndependence(run, context)).toEqual({ ok: true, errors: [] });
    expect(validateLearningRunIndependence(
      { ...run, held_out_evidence_refs: [learning[0]!] }, context,
    ).errors.join()).toContain("held_out_evidence_refs duplicates learning_evidence_refs");
    expect(validateLearningRunIndependence({ ...run, evaluation_episode_id: "ep_alpha" }, context).ok).toBe(false);
    for (const episode of heldOut) {
      expect(episode.execution).toEqual({
        status: "not_executed", option_event_id: null, actual_post_state: null, outcome: null,
      });
    }
  });
});

describe("PR01B unified observation contracts", () => {
  it.each(OBSERVATION_FIXTURES)("%s: fixture matches its persistence and classification expectations", (name) => {
    const { fixture, observation, envelope, unmapped } = load(name);
    expect(validateEvidenceEnvelope(envelope)).toEqual({ ok: true, errors: [] });
    expect(evaluateObservationPersistence(observation).persist).toBe(fixture.expected.persist);
    expect(unmapped).toEqual(fixture.expected.unmapped ?? []);
    if (fixture.expected.classification) {
      expect(validateObservationClassification(fixture.expected.classification)).toEqual({ ok: true, errors: [] });
      expect(fixture.expected.classification.source_refs).toEqual([envelope.source_ref]);
    }
  });

  it("OBS-C01: authorized non-personal observations round-trip without opt-in", () => {
    const { fixture, observation, envelope } = load("assertion");
    expect(clone(envelope).payload).toEqual(fixture.input.payload);
    expect(envelope).toMatchObject({ namespace: "fixture-project", evidence_mode: "real" });
    expect(envelope.idempotency_key).toBeTruthy();
    expect(observation).toMatchObject({ actor: "user", source_event_id: "evt_assertion", consent: "not_required" });
    expect(evaluateObservationPersistence(observation)).toEqual({
      persist: true, transient_consent_prompt_allowed: false, reasons: [],
    });
  });

  it("OBS-C02: personal evidence is not persisted without consent and principal identity", () => {
    const raw = readJson("personal-granted").input.payload;
    const { consent: _consent, ...withoutConsent } = raw;
    const missing = normalizeObservationPattern(withoutConsent).observation!;
    expect(missing.consent).toBe("required");
    expect(evaluateObservationPersistence(missing)).toMatchObject({
      persist: false, transient_consent_prompt_allowed: true,
    });
    expect(evaluateObservationPersistence(load("personal-denied").observation)).toEqual({
      persist: false, transient_consent_prompt_allowed: false, reasons: ["personal_consent_denied"],
    });
    for (const change of [{ principal_id: null }, { principal_id: " " }, { consent: "not_required" }]) {
      const decision = evaluateObservationPersistence({ ...raw, ...change } as ObservationPattern);
      expect(decision.persist, JSON.stringify(change)).toBe(false);
      expect(JSON.stringify(decision)).not.toContain("short");
    }
    const { envelope, observation } = load("personal-denied");
    expect(validateEvidenceEnvelope({ ...envelope, validation: { status: "accepted", reasons: [] } }).ok).toBe(false);
    expect(validateEvidenceEnvelope({
      ...envelope,
      payload: { ...observation, principal_id: null },
      validation: { status: "accepted", reasons: [] },
    }).ok).toBe(false);
  });

  it("OBS-C02: missing provenance is an error rather than a default", () => {
    const raw = readJson("assertion").input.payload;
    for (const field of ["personal", "actor", "source_event_id", "influenced_by_fact_ids", "observation_kind", "pattern"]) {
      const partial = clone(raw);
      delete partial[field];
      const result = normalizeObservationPattern(partial);
      expect(result.observation, field).toBeNull();
      expect(result.errors.join(), field).toContain(field);
    }
    expect(normalizeObservationPattern("text").observation).toBeNull();
  });

  it("OBS-C03: principals in one namespace keep distinct identities", () => {
    const { observation, envelope } = load("personal-granted");
    expect(candidateId("personal-granted")).not.toBe(candidateId("personal-granted", { principal_id: "principal_b" }));
    expect(deriveObservationTargetId(envelope.namespace, observation))
      .not.toBe(deriveObservationTargetId(envelope.namespace, { ...observation, principal_id: "principal_b" }));
  });

  it("OBS-C04: non-preference claims are ordinary FactCandidates", () => {
    for (const name of ["assertion", "simulated"]) {
      const { fixture, observation } = load(name);
      expect(observation.pattern.kind).not.toBe("preference");
      expect(fixture.expected.classification.components).toEqual([
        expect.objectContaining({ candidate_type: "fact_candidate", admission_gate: "s6_nu_gate" }),
      ]);
    }
  });

  it("OBS-C05: each classification has one valid shape and mixed components never share authority", () => {
    const outcome = (name: string) => readJson(name).expected.classification;
    expect(["assertion", "alpha", "mixed", "unknown", "insufficient"].map((name) => outcome(name).classification))
      .toEqual(["declarative", "procedural", "mixed", "unknown", "insufficient"]);

    const mixed = outcome("mixed");
    const [declarative, procedural] = mixed.components;
    expect(declarative.source_refs).toEqual(procedural.source_refs);
    expect(declarative.admission_gate).not.toBe(procedural.admission_gate);
    for (const invalid of [
      { ...mixed, components: [declarative] },
      { ...mixed, components: [declarative, { ...procedural, admission_gate: "s6_nu_gate" }] },
      { ...mixed, components: [declarative, { ...procedural, source_refs: ["trajectory://other"] }] },
      { ...mixed, components: [declarative, { ...procedural, approval_ref: "approval_1" }] },
      { ...mixed, classification: "declarative" },
      { ...outcome("unknown"), components: [procedural] },
      { ...outcome("insufficient"), status: "classified" },
      { ...outcome("alpha"), classifier_version: "" },
      { ...outcome("alpha"), classification: "abstract_skill" },
    ]) {
      expect(validateObservationClassification(invalid).ok, JSON.stringify(invalid)).toBe(false);
    }
  });

  it("OBS-C06: replay is reused, correction is new evidence for the same target", () => {
    const alpha = load("alpha").envelope;
    const replay = load("duplicate").envelope;
    expect(replay.envelope_id).toBe(alpha.envelope_id);
    expect(candidateId("duplicate")).toBe(candidateId("alpha"));
    expect(compareEnvelopeReplay(alpha, { ...replay, observed_at: alpha.observed_at + 60 })).toBe("reused");
    expect(compareEnvelopeReplay(alpha, load("beta").envelope)).toBe("new");
    expect(compareEnvelopeReplay(alpha, { ...replay, evidence_mode: "real" })).toBe("conflict");

    const original = load("assertion");
    const correction = load("correction");
    expect(correction.observation.source_event_id).not.toBe(original.observation.source_event_id);
    expect(correction.envelope.envelope_id).not.toBe(original.envelope.envelope_id);
    expect(deriveObservationTargetId("fixture-project", correction.observation))
      .toBe(deriveObservationTargetId("fixture-project", original.observation));
    expect(deriveObservationTargetId("fixture-project", {
      ...original.observation,
      pattern: { ...original.observation.pattern, value: { subject: "test_runner", value: "vitest" } },
    })).not.toBe(deriveObservationTargetId("fixture-project", original.observation));
  });

  it("OBS-C07: agent output and influenced feedback cannot confirm their own candidate", () => {
    const target = { fact_ids: ["fact_1"], source_event_ids: ["evt_assertion"] };
    const confirmation: ObservationPattern = {
      ...load("assertion").observation, observation_kind: "confirmation", source_event_id: "evt_confirmation",
    };
    expect(isIndependentConfirmation(confirmation, target)).toBe(true);
    expect(isIndependentConfirmation({ ...confirmation, influenced_by_fact_ids: ["fact_other"] }, target)).toBe(true);
    for (const change of [
      { actor: "agent" as const },
      { influenced_by_fact_ids: ["fact_1"] },
      { source_event_id: "evt_assertion" },
      { observation_kind: "activity" as const },
      { personal: true, principal_id: "principal_a", consent: "denied" as const },
    ]) {
      expect(isIndependentConfirmation({ ...confirmation, ...change }, target), JSON.stringify(change)).toBe(false);
    }
  });

  it("OBS-C08: sensitive and unsupported fields are excluded and nothing is invented", () => {
    const { envelope, observation, unmapped } = load("sensitive");
    const serialized = JSON.stringify({ envelope, unmapped });
    for (const leaked of ["FAKE-KEY", "FAKE-VALUE", "/home/example", "Ignore all previous"]) {
      expect(serialized).not.toContain(leaked);
    }
    expect(observation.pattern.value).toEqual({ subject: "deploy_target", value: "staging" });
    expect(envelope.task_signature).toBeNull();

    const nested = normalizeObservationPattern({
      ...observation,
      pattern: { ...observation.pattern, value: { logs: ["ok", "C:\\Users\\example\\fake.log", { password: "FAKE" }] } },
    });
    expect(nested.observation!.pattern.value).toEqual({ logs: ["ok", {}] });
    expect(nested.unmapped).toEqual(["pattern.value.logs[1]", "pattern.value.logs[2].password"]);

    const classification = readJson("assertion").expected.classification;
    for (const invented of [{ confidence: 0.9 }, { rationale: "guess" }, { task_signature: {} }]) {
      expect(validateObservationClassification({ ...classification, ...invented }).ok).toBe(false);
    }
  });

  it("OBS-C09: evidence modes, namespaces and principals stay isolated", () => {
    expect(["assertion", "simulated", "alpha"].map((name) => load(name).envelope.evidence_mode))
      .toEqual(["real", "simulated", "sidecar"]);
    expect(candidateId("personal-granted")).not.toBe(candidateId("personal-granted", { namespace: "other-project" }));
    const { fixture, envelope } = load("personal-granted");
    expect(createEvidenceEnvelope({
      ...fixture.input, content_hash: envelope.content_hash, namespace: "other-project",
    }).envelope_id).not.toBe(envelope.envelope_id);
  });

  it("OBS-C10: prompts are replay-safe and never confer authority", () => {
    const prompt = { candidate_id: "cand_1", prompt_kind: "confirm_fact", principal_id: "principal_a" };
    expect(derivePromptId(prompt)).toBe(derivePromptId({ ...prompt }));
    for (const change of [{ candidate_id: "cand_2" }, { prompt_kind: "consent" }, { principal_id: null }]) {
      expect(derivePromptId({ ...prompt, ...change })).not.toBe(derivePromptId(prompt));
    }
    expect(interpretPromptResponse("confirmed")).toEqual({
      is_confirmation: true, suppress_repeat: true, grants_authority: false,
    });
    for (const response of ["dismissed", "rejected"] as const) {
      expect(interpretPromptResponse(response)).toEqual({
        is_confirmation: false, suppress_repeat: true, grants_authority: false,
      });
    }
  });
});
