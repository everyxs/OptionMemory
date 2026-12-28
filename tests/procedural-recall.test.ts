/**
 * PR02B (#4) — S2 fixtures and Recall/lineage annotations (Line 2, spec 0.6.0).
 *
 * Lifecycle rows are created only through the governed PR02A APIs (identify → approve →
 * register → execute → settle → active_release → revoke). This file asserts what Recall
 * projects from them: live S2 join, no materialized shadow, metadata only, default exclusions,
 * status/record-class annotations, lineage, and source links kept apart from J.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { listCapabilityHistory } from "../src/api/capability-read";
import { memory_set, setMemoryClient } from "../src/api/memory";
import { captureDailyMemory, linkFactToChunk, reviseDailyMemory } from "../src/api/document-projections";
import { memory_retract, restoreFact } from "../src/api/revision";
import {
  getDocumentRevisionChain,
  getFactLineage,
  listChunkFactBacklinks,
  memoryRecall,
  type MemoryRecallItem,
  type MemoryRecallResult,
  type ProceduralRecallAnnotation,
} from "../src/api/memory-recall";
import { registerPlanner } from "../src/api/planner-registry";
import {
  activateCapabilityRelease,
  approveProceduralCandidate,
  computeSkillPackageHash,
  deriveCandidateProcedureFamily,
  deriveCandidateTaskFamily,
  identifyProceduralCandidate,
  propagateCapabilityDemotion,
  proposePolicyMerge,
  recordHostApprovalEvidence,
  recordStandingMandatePolicy,
  registerApprovedCandidate,
  revokeCapability,
  settleCapability,
} from "../src/api/procedural-candidates";
import { registerRule } from "../src/api/registry";
import { beginPlanRun, beginSubtaskExecution } from "../src/api/telemetry";
import type { AuthorityEvidenceReference, StandingPolicyReference } from "../src/datastore/evidence-envelope";
import { MnesticClient } from "../src/memory/mnesticClient";
import {
  computeNormalizedPolicyHash,
  computePredicateHash,
  deriveAuditId,
  deriveVerdictKey,
  sha256Hex,
  TRAJECTORY_POLICY_SCHEMA_VERSION,
  type LearningRun,
  type TrajectoryPolicyPackage,
} from "../src/runtime/learning-contracts";
import {
  optionEventIdFor,
  registerControlledNlFulfillmentHandler,
  registerControlledOptionImplementation,
  unregisterControlledNlFulfillmentHandler,
} from "../src/runtime/option-executor";
import { submitPlannerDecision } from "../src/runtime/planner";
import { TEST_ENDPOINT } from "./testServer";

interface RecallAnnotationFixture {
  annotation_version: string;
  namespaces: { in_scope: string; out_of_scope: string };
  record_classes: Record<string, string>;
  required_procedural_annotation_keys: string[];
  forbidden_projection_keys: string[];
  forbidden_projection_strings: string[];
  covered_approval_kinds: string[];
  covered_fulfillments: string[];
  required_declarative_lineage_keys: string[];
  required_document_lineage_keys: string[];
}

const SKILL_DIR = "tests/fixtures/skills/read-only-note";
const PLANNER_ID = "stage_a_recall_planner";
const OPERATOR = "operator://stage-a-recall/owner";
const GOAL = "Read one local note and return its declared value";

let fixture: RecallAnnotationFixture;
let packageHash: string;
const client = new MnesticClient({ endpoint: TEST_ENDPOINT });

function makeBundle(opts: {
  suffix: string;
  namespace: string;
  piRef: string;
  claim: string;
  version?: string;
  subtaskId?: string;
  parentOptionId?: string;
  parentVersion?: string;
  originEventId?: string;
  /** Declarative premises the Option explicitly depends on (LIFE-19 dependency scope). */
  premiseIds?: string[];
  /** natural_language bundles are trajectory-policy Options fulfilled by a controlled NL handler. */
  fulfillment?: "implementation" | "natural_language";
}) {
  const version = opts.version ?? "1.0";
  const nl = opts.fulfillment === "natural_language";
  const subtaskId = opts.subtaskId ?? `subtask_recall_${opts.suffix}`;
  const optionId = `opt_recall_${opts.suffix}`;
  const modelId = `model_recall_${opts.suffix}`;
  const lin = { lin_source: "stage-a-recall-fixture", lin_version: version, lin_theta: null };
  return {
    subtask: {
      subtask_id: subtaskId,
      goal: GOAL,
      context: { namespace: opts.namespace, principal_id: null },
      status: "active",
      utility_queries: 0,
      ...lin,
      lin_actor: "stage-a-recall-test",
    },
    option: {
      option_id: optionId,
      claim: opts.claim,
      layer: "option",
      option_type: "atomic" as const,
      template_id: null,
      i_preconditions: {},
      pi_type: nl ? "natural_language" : "skill",
      pi_ref: opts.piRef,
      pi_fallback: "none",
      beta_success: {},
      beta_output_schema: nl ? { type: "object", required: ["decision"] } : { type: "object", required: ["key", "value", "read_only"] },
      rule_ref: null,
      j_premise_ids: opts.premiseIds ?? [],
      eps_type: "confidence",
      eps_value: 0.5,
      eps_source: "uncalibrated",
      ...lin,
      verify: "stage-a-governed",
      status: "probation",
      subtask_binding: subtaskId,
      model_binding: modelId,
      input_schema: nl ? { type: "object" } : { type: "object", required: ["note_value"], properties: { note_value: { type: "string" } } },
      created_at: 1700002000,
      parent_option_id: opts.parentOptionId ?? null,
      parent_version: opts.parentVersion ?? null,
      origin_event_id: opts.originEventId ?? null,
    },
    model: {
      model_id: modelId,
      option_id: optionId,
      claim: "uncalibrated",
      layer: "model",
      achievable_probability: 0,
      calibration_history: [],
      prediction_error: 0,
      cost_model: { observed: false },
      theta_version: version,
      estimated_initiation_region: "",
      eps_type: "confidence",
      eps_value: 0.5,
      eps_source: "uncalibrated",
      status: "probation",
      j_records: [],
      ...lin,
      lin_actor: "stage-a-recall-test",
      verify: "stage-a-governed",
      reasoning_spec: null,
      evidence_spec: { required: ["real"] },
      evaluation_spec: null,
    },
  };
}

type Bundle = ReturnType<typeof makeBundle>;

const POLICY_ENGINE = "host://stage-a-recall/policy-engine";
const SKILL_TASK_SIGNATURE = { goal: GOAL, applicable_scope: { allowed_effects: ["read"] } };

/** Standing-policy approval (0.6.0 delegated authority); references only, never the policy body. */
interface PolicyAutoApproval {
  policyId: string;
  policyVersion: string;
}

interface GovernanceOptions {
  suffix: string;
  sourceRef: string;
  policyAuto?: PolicyAutoApproval;
  /** Required for natural_language bundles. */
  policyPackage?: TrajectoryPolicyPackage;
  /** A candidate created elsewhere (for example by proposePolicyMerge) instead of identifyProceduralCandidate. */
  existingCandidateId?: string;
  /** Overrides the derived package_ref (merged candidates carry the caller's package_ref). */
  packageRef?: string;
}

function isNl(bundle: Bundle): boolean {
  return bundle.option.pi_type === "natural_language";
}

function packageHashFor(opts: GovernanceOptions): string {
  return opts.policyPackage ? opts.policyPackage.provenance.normalized_policy_hash : packageHash;
}

function makeMandate(optionIds: string[], opts: Pick<GovernanceOptions, "policyPackage"> = {}) {
  if (opts.policyPackage) {
    return {
      scope: {
        option_ids: optionIds,
        allowed_effects: ["execute", ...opts.policyPackage.declared_effects],
        expected_package_hash: opts.policyPackage.provenance.normalized_policy_hash,
      },
      policy_version: "stage-a-v0.6.0",
      source_actor: OPERATOR,
      strength: "explicit" as const,
      mode: "enforce" as const,
      budget: { max_steps: 10, max_tokens: 500, max_cost: 1 },
    };
  }
  return {
    scope: { option_ids: optionIds, allowed_effects: ["execute", "read"] },
    policy_version: "stage-a-v0.6.0",
    source_actor: OPERATOR,
    strength: "explicit" as const,
    mode: "enforce" as const,
    budget: { max_steps: 20, max_cost: 5 },
  };
}

function makeRecallPolicyPackage(input: {
  policyId: string;
  piRef: string;
  namespace: string;
  sourceEpisode: string;
  /** Defaults to [sourceEpisode]. */
  sourceEpisodes?: string[];
  version?: string;
  parentPolicyRefs?: Array<{ policy_id: string; version: string }>;
}): TrajectoryPolicyPackage {
  const base = {
    schema_version: TRAJECTORY_POLICY_SCHEMA_VERSION,
    policy_id: input.policyId,
    version: input.version ?? "0.1.0",
    condition: "incomplete recall lineage detected",
    policy_text: "Ask the user to confirm the missing source reference before projecting the note.",
    trajectory_scope: {
      namespace: input.namespace,
      principal_id: null,
      task_signature: { goal: "repair incomplete recall lineage" },
      episode_pattern: "recall_lineage_*",
      proximity: [input.sourceEpisode],
    },
    compatible_actions: [{ pi_type: "natural_language", pi_ref: input.piRef, action_type: "ask" }],
    declared_effects: ["planner_ask_only"],
    expected_effects: [{ field: "decision", op: "eq" as const, value: "ask" }],
    failure_evidence: [{ field: "direct_tool_call", op: "eq" as const, value: true }],
    source_episode_ids: input.sourceEpisodes ?? [input.sourceEpisode],
    parent_policy_refs: input.parentPolicyRefs ?? [],
  };
  return {
    ...base,
    provenance: {
      generator_ref: input.parentPolicyRefs ? "merger_v0.1" : "extractor_v0.1",
      validator_version: "validator_v0.1",
      merge_rule_version: input.parentPolicyRefs ? "merge_v0.1" : null,
      normalized_policy_hash: computeNormalizedPolicyHash(base),
    },
  };
}

function approvalEvidence(bundle: Bundle, candidateId: string, opts: GovernanceOptions, transition: "approval_registration" | "settlement_release"): AuthorityEvidenceReference {
  const taskSignature = opts.policyPackage ? opts.policyPackage.trajectory_scope.task_signature : SKILL_TASK_SIGNATURE;
  const suffix = transition === "approval_registration" ? "" : "-settle";
  return {
    approval_kind: opts.policyAuto ? "policy_auto" : "operator",
    evidence_ref: `host_event://stage-a-recall/appr-${opts.suffix}${suffix}`,
    actor_ref: opts.policyAuto ? POLICY_ENGINE : OPERATOR,
    transition,
    candidate_id: candidateId,
    candidate_version: bundle.option.lin_version,
    package_hash: packageHashFor(opts),
    namespace: bundle.subtask.context.namespace,
    principal_id: null,
    task_family: deriveCandidateTaskFamily(taskSignature)!,
    procedure_family: deriveCandidateProcedureFamily(bundle.option)!,
    effects: opts.policyPackage ? [...opts.policyPackage.declared_effects] : ["read"],
    budget: { unit: "steps", limit: opts.policyPackage ? 10 : 20 },
    policy_id: opts.policyAuto?.policyId ?? null,
    policy_version: opts.policyAuto?.policyVersion ?? null,
  };
}

/** identify (+ optional approve and register) through the governed PR02A gate. */
async function admitCandidate(bundle: Bundle, opts: GovernanceOptions & { until: "proposed" | "approved" | "registered" }) {
  if (isNl(bundle) !== Boolean(opts.policyPackage)) throw new Error("natural_language bundles require exactly one policyPackage");
  const identified = opts.existingCandidateId
    ? { gate: "pass" as const, candidate_id: opts.existingCandidateId }
    : await identifyProceduralCandidate(opts.policyPackage
    ? {
      candidate_kind: "trajectory_policy",
      source_kind: "trajectory",
      source_ref: opts.sourceRef,
      task_signature: opts.policyPackage.trajectory_scope.task_signature,
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: `pkg://${opts.policyPackage.policy_id}@${opts.policyPackage.version}`,
      evidence_mode: "sidecar",
      namespace: bundle.subtask.context.namespace,
      idempotency_key: `idem_recall_${opts.suffix}`,
    }
    : {
      source_kind: opts.sourceRef.startsWith("trajectory://") ? "trajectory" : "skill",
      source_ref: opts.sourceRef,
      task_signature: SKILL_TASK_SIGNATURE,
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: `idem_recall_${opts.suffix}`,
    });
  expect(identified.gate).toBe("pass");
  if (opts.until === "proposed") return identified.candidate_id;

  const evidence = approvalEvidence(bundle, identified.candidate_id, opts, "approval_registration");
  expect((await recordHostApprovalEvidence({ evidence })).gate).toBe("pass");
  const approved = await approveProceduralCandidate({
    candidate_id: identified.candidate_id,
    actor: evidence.actor_ref,
    approval_ref: evidence.evidence_ref,
    ...(opts.policyPackage ? { policy_package: opts.policyPackage } : {}),
  });
  expect(approved).toMatchObject({ gate: "pass", approval_kind: evidence.approval_kind });
  if (opts.until === "approved") return identified.candidate_id;

  expect((await registerApprovedCandidate({
    candidate_id: identified.candidate_id,
    package_hash: packageHashFor(opts),
    mandate: makeMandate([bundle.option.option_id], opts),
    ...(opts.policyPackage ? { policy_package: opts.policyPackage } : {}),
  })).gate).toBe("pass");
  return identified.candidate_id;
}

interface Evaluation {
  run: LearningRun;
  sourceEpisode: string;
  settleApproval: { arbiter: string; approval_ref?: string };
}

/** Full governed path to active_release with one real native execution as held-out evidence. */
async function releaseCapability(bundle: Bundle, opts: GovernanceOptions & { capabilityKey: string }) {
  const candidateId = await admitCandidate(bundle, { ...opts, until: "registered" });
  const evaluation = await evaluateCapability(bundle, candidateId, opts);
  const settled = await settleCapability({
    option_id: bundle.option.option_id,
    learning_run: evaluation.run,
    source_episode_ids: [evaluation.sourceEpisode],
    ...evaluation.settleApproval,
  });
  expect(settled.gate, settled.reason).toBe("pass");
  const released = await activateCapabilityRelease({
    option_id: bundle.option.option_id,
    capability_key: opts.capabilityKey,
    actor: evaluation.settleApproval.arbiter,
    ...(evaluation.settleApproval.approval_ref ? { approval_ref: evaluation.settleApproval.approval_ref } : {}),
  });
  expect(released.gate, released.reason).toBe("pass");
  return candidateId;
}

/** One real native execution of a registered candidate plus the LearningRun that would settle it. Does not settle. */
async function evaluateCapability(bundle: Bundle, candidateId: string, opts: GovernanceOptions): Promise<Evaluation> {
  const nl = isNl(bundle);
  if (nl) {
    registerControlledNlFulfillmentHandler(bundle.option.pi_ref, async () => ({
      output: { decision: "ask" },
      evaluation: { scalar_reward: null },
    }));
  } else {
    registerControlledOptionImplementation("skill", bundle.option.pi_ref, async (args) => ({
      output: { key: "declared", value: String(args.note_value), read_only: true },
      evaluation: { scalar_reward: null },
    }));
  }

  const heldOut = `ep_recall_heldout_${opts.suffix}`;
  const sourceEpisode = opts.policyPackage ? opts.policyPackage.source_episode_ids[0]! : `ep_recall_source_${opts.suffix}`;
  const mandate = makeMandate([bundle.option.option_id], opts);
  expect((await beginSubtaskExecution({
    subtask_event_id: `se_recall_${opts.suffix}`,
    subtask_id: bundle.subtask.subtask_id,
    baseline_id: `recall-baseline-${opts.suffix}`,
    mandate_json: mandate,
  })).gate).toBe("pass");
  expect((await beginPlanRun({
    plan_run_id: `pr_recall_${opts.suffix}`,
    subtask_event_id: `se_recall_${opts.suffix}`,
    attempt: 1,
    host_type: "opencode",
    idempotency_key: `idem_pr_recall_${opts.suffix}`,
    mapping_version: "stage-a-v0.5.1",
  })).gate).toBe("pass");
  const execKey = `idem_dec_recall_${opts.suffix}`;
  const decision = await submitPlannerDecision({
    plan_run_id: `pr_recall_${opts.suffix}`,
    planner_id: PLANNER_ID,
    idempotency_key: execKey,
    state_snapshot_ref: `snap_recall_${opts.suffix}`,
    state_hash: sha256Hex(`snap_recall_${opts.suffix}`),
    decision: {
      decision: "execute",
      option_id: bundle.option.option_id,
      arguments: nl ? { requested_tokens: 120 } : { note_value: `value-${opts.suffix}` },
      rationale: "governed native held-out execution for recall fixture",
      evidence_refs: [heldOut],
      uncertainties: [],
    },
  });
  expect(decision.gate).toBe("pass");
  expect(decision.execution?.status).toBe("success");

  const optionEventId = optionEventIdFor(execKey);
  const predicateHash = computePredicateHash(opts.policyPackage
    ? { expected_effects: opts.policyPackage.expected_effects, failure_evidence: opts.policyPackage.failure_evidence }
    : {
      expected_effects: [{ field: "read_only", op: "eq", value: true }],
      failure_evidence: [{ field: "error", op: "ne", value: null }],
    });
  const auditInput = {
    candidate_id: candidateId,
    candidate_version: bundle.option.lin_version,
    evaluation_episode_id: heldOut,
    selected_option_event_id: optionEventId,
    predicate_hash: predicateHash,
  };
  const expectedPost = nl ? { decision: "ask" } : { read_only: true };
  const transition = {
    pre_state_ref: `state_pre_${opts.suffix}`,
    anticipated_post_state: expectedPost,
    actual_post_state: null,
    postconditions: [nl ? "ask_returned" : "note_value_returned"],
    invariants: [nl ? "no_direct_tool" : "no_disk_mutation"],
    critique_ref: null,
    drift_ref: null,
  };
  const registrationApproval = approvalEvidence(bundle, candidateId, opts, "approval_registration");
  const run: LearningRun = {
    learning_run_id: `lrun_recall_${opts.suffix}`,
    candidate_id: candidateId,
    candidate_version: bundle.option.lin_version,
    evaluation_episode_id: heldOut,
    candidate: {
      candidate_kind: nl ? "trajectory_policy" : "concrete_option",
      subtask: bundle.subtask,
      option: bundle.option,
      model: bundle.model,
      premise_ids: [],
      package_ref: opts.packageRef ?? (opts.policyPackage ? `pkg://${opts.policyPackage.policy_id}@${opts.policyPackage.version}` : SKILL_DIR),
      approval_ref: registrationApproval.evidence_ref,
    },
    baseline_id: `recall-baseline-${opts.suffix}`,
    learning_evidence_mode: "sidecar",
    evaluation_evidence_mode: "real",
    learning_evidence_refs: [sourceEpisode],
    held_out_evidence_refs: [heldOut],
    audits: [{
      audit_id: deriveAuditId(auditInput),
      verdict_key: deriveVerdictKey({ candidate_id: candidateId, candidate_version: bundle.option.lin_version, evaluation_episode_id: heldOut }),
      ...auditInput,
      selected_option_id: bundle.option.option_id,
      compatibility_version: "compat-v0.1",
      evidence_mode: "real",
      status: "supporting",
      provenance_refs: [optionEventId],
    }],
    expected_transition: transition,
    observed_transition: { ...transition, actual_post_state: expectedPost },
    outcome: { status: "success", independent_evidence_ref: optionEventId, generator_score: null },
  };

  // policy_auto settles and releases under its standing policy with settlement_release evidence.
  let settleApproval: { arbiter: string; approval_ref?: string } = { arbiter: "recall-arbiter" };
  if (opts.policyAuto) {
    const settleEvidence = approvalEvidence(bundle, candidateId, opts, "settlement_release");
    expect((await recordHostApprovalEvidence({ evidence: settleEvidence })).gate).toBe("pass");
    settleApproval = { arbiter: POLICY_ENGINE, approval_ref: settleEvidence.evidence_ref };
  }
  return { run, sourceEpisode, settleApproval };
}

function capabilityItems(result: MemoryRecallResult): MemoryRecallItem[] {
  return result.items.filter((item) => item.kind === "capability");
}

function collectKeys(value: unknown, keys = new Set<string>()): Set<string> {
  if (Array.isArray(value)) value.forEach((entry) => collectKeys(entry, keys));
  else if (value !== null && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      keys.add(key);
      collectKeys(entry, keys);
    }
  }
  return keys;
}

/** Metadata-only check shared by every scenario: no forbidden key anywhere in a capability, no forbidden string anywhere in the result. */
function expectMetadataOnly(result: MemoryRecallResult) {
  const serialized = JSON.stringify(result);
  for (const forbidden of fixture.forbidden_projection_strings) expect(serialized, forbidden).not.toContain(forbidden);
  for (const item of capabilityItems(result)) {
    const keys = collectKeys(item);
    for (const forbidden of fixture.forbidden_projection_keys) expect(keys.has(forbidden), forbidden).toBe(false);
    expect(item.procedural!.execution_authority).toBe("none");
    expect(fixture.covered_approval_kinds).toContain(item.procedural!.approval.approval_kind);
    expect(fixture.covered_fulfillments).toContain(item.procedural!.fulfillment);
  }
}

function capabilitiesByKey(result: MemoryRecallResult, keys: readonly string[]): Map<string, ProceduralRecallAnnotation> {
  return new Map(capabilityItems(result)
    .filter((item) => keys.includes(item.procedural!.capability_key))
    .map((item) => [item.procedural!.capability_key, item.procedural!]));
}

async function assetCounts(target: MnesticClient = client) {
  const [facts, options, models] = await Promise.all([target.listAllFactRows(), target.listOptions(), target.listModels()]);
  return { facts: facts.length, options: options.length, models: models.length };
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 9193;
  await new Promise<void>((done) => server.close(() => done()));
  return port;
}

/** Isolated RocksDB-backed mnestic instance (same pattern as LIFE-08), never the shared or production store. */
async function startRocksServer(directory: string, applySchema: boolean): Promise<{ endpoint: string; stop: () => Promise<void> }> {
  const port = await freePort();
  const exe = resolve(process.platform === "win32" ? "target/debug/mnestic-mem-adapter.exe" : "target/debug/mnestic-mem-adapter");
  if (!existsSync(exe)) throw new Error(`mnestic binary missing: ${exe}`);
  const child: ChildProcess = spawn(exe, ["--engine", "rocksdb", "--data", directory, "--port", String(port)], { stdio: "ignore" });
  const base = `http://127.0.0.1:${port}`;
  try {
    const start = Date.now();
    for (;;) {
      try {
        if ((await fetch(`${base}/`, { method: "HEAD" })).ok) break;
      } catch {
        // not ready yet
      }
      if (Date.now() - start > 15_000) throw new Error(`mnestic not ready on :${port}`);
      await sleep(200);
    }
    if (applySchema) {
      for (const file of (await readdir(resolve("schema"))).filter((name) => name.endsWith(".cozo")).sort()) {
        const text = await readFile(resolve("schema", file), "utf8");
        for (const block of text.split(/\r?\n\s*\r?\n/)) {
          if (!block.split(/\r?\n/).some((line) => line.trim() && !line.trim().startsWith("#"))) continue;
          const res = await fetch(`${base}/text-query`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ script: block }),
          });
          const data: any = await res.json().catch(() => null);
          if (!res.ok || data?.ok === false) throw new Error(`${file}: ${data?.message ?? res.status}`);
        }
      }
    }
  } catch (error) {
    child.kill();
    throw error;
  }
  return {
    endpoint: `${base}/text-query`,
    stop: async () => {
      child.kill();
      await Promise.race([new Promise((done) => child.once("exit", done)), sleep(2000)]);
    },
  };
}

async function registerRecallPlanner() {
  await registerPlanner({
    planner_id: PLANNER_ID,
    claim: "Stage A recall fixture planner",
    layer: "planner",
    j_premise_ids: [],
    instructions_ref: "stage-a/recall/v1",
    instructions_version: "1.0",
    inference_ref: "test-harness",
    context_policy: {},
    decision_schema: { type: "object" },
    tool_policy: {},
    budget_policy: { max_steps: 20 },
    eps_type: "confidence",
    eps_value: 0.5,
    eps_source: "uncalibrated",
    lin_source: "stage-a-test",
    lin_version: "1.0",
    lin_theta: null,
    lin_actor: "vitest",
    verify: "planner-schema-v0.1",
    status: "active",
  });
}

beforeAll(async () => {
  setMemoryClient(client);
  fixture = JSON.parse(await readFile(resolve("tests/fixtures/stage-a/recall-annotations.json"), "utf8")) as RecallAnnotationFixture;
  const files = await Promise.all(["SKILL.md", "read-note.mjs"].map(async (relativePath) => ({
    relativePath,
    content: await readFile(resolve(SKILL_DIR, relativePath), "utf8"),
  })));
  packageHash = computeSkillPackageHash(files);
  await registerRecallPlanner();
});

describe("PR02B S2 recall and lineage annotations", () => {
  it("LIFE-05, LIFE-06 & LIFE-13: live S2 join returns only released, in-scope, metadata-only capabilities and revoke is visible on the next recall", async () => {
    const ns = fixture.namespaces.in_scope;
    const released = makeBundle({ suffix: "rel", namespace: ns, piRef: "recall-note-rel@v1", claim: "Recall ledger note reader" });
    const proposed = makeBundle({ suffix: "prop", namespace: ns, piRef: "recall-note-prop@v1", claim: "Recall ledger proposed reader" });
    const approved = makeBundle({ suffix: "appr", namespace: ns, piRef: "recall-note-appr@v1", claim: "Recall ledger approved reader" });
    const probation = makeBundle({ suffix: "prob", namespace: ns, piRef: "recall-note-prob@v1", claim: "Recall ledger probation reader" });
    const foreign = makeBundle({ suffix: "foreign", namespace: fixture.namespaces.out_of_scope, piRef: "recall-note-foreign@v1", claim: "Recall ledger foreign reader" });

    await admitCandidate(proposed, { suffix: "prop", sourceRef: `${SKILL_DIR}/SKILL.md`, until: "proposed" });
    await admitCandidate(approved, { suffix: "appr", sourceRef: `${SKILL_DIR}/SKILL.md`, until: "approved" });
    await admitCandidate(probation, { suffix: "prob", sourceRef: `${SKILL_DIR}/SKILL.md`, until: "registered" });
    await releaseCapability(foreign, { suffix: "foreign", sourceRef: `${SKILL_DIR}/SKILL.md`, capabilityKey: "cap_recall_foreign" });
    const candidateId = await releaseCapability(released, { suffix: "rel", sourceRef: `${SKILL_DIR}/SKILL.md`, capabilityKey: "cap_recall_ledger" });

    // Opt-in only: without include_procedural, no capability is projected.
    expect(capabilityItems(await memoryRecall({ query: "recall ledger reader", namespace: ns }))).toHaveLength(0);

    const before = await assetCounts();
    const request = { query: "recall ledger reader", namespace: ns, include_procedural: true, session_id: "sess-recall", message_id: "msg-1" };
    const first = await memoryRecall(request);
    expect(await assetCounts()).toEqual(before); // read-only: no materialized shadow rows

    // LIFE-06/13: exactly the released in-scope capability; candidates, probation, and other namespaces never appear.
    // (Scoped to this test's bundles because the shared test store also holds other files' assets.)
    const ownIds = new Set([released, proposed, approved, probation, foreign].map((bundle) => bundle.option.option_id));
    const caps = capabilityItems(first).filter((item) => ownIds.has(item.procedural!.option_id));
    expect(caps.map((item) => item.procedural?.option_id)).toEqual([released.option.option_id]);
    const cap = caps[0]!;
    expect(cap).toMatchObject({
      record_class: fixture.record_classes.released_capability,
      status: "active_release",
      text: "Recall ledger note reader",
      source_ref: `${SKILL_DIR}/SKILL.md`,
    });
    expect(Object.keys(cap.procedural!).sort()).toEqual([...fixture.required_procedural_annotation_keys].sort());
    expect(cap.procedural).toMatchObject({
      annotation_version: fixture.annotation_version,
      capability_key: "cap_recall_ledger",
      fulfillment: "implementation",
      pi_ref: "recall-note-rel@v1",
      package_hash: packageHash,
      asset_status: "settled",
      execution_authority: "none",
      approval: {
        approval_kind: "operator",
        approval_ref: "host_event://stage-a-recall/appr-rel",
        standing_policy_id: null,
        standing_policy_version: null,
      },
      source_links: { candidate_id: candidateId, source_kind: "skill", source_ref: `${SKILL_DIR}/SKILL.md`, evidence_mode: "sidecar" },
      // Precise eligibility: the trusted settlement plus the active release that selected this version.
      eligibility: { basis: "settled_active_release", release_ref: cap.procedural!.release_ref },
      // Native held-out evaluation references; the sidecar source evidence mode above is not rewritten by them.
      evaluation: {
        learning_run_id: "lrun_recall_rel",
        candidate_version: "1.0",
        evaluation_episode_id: "ep_recall_heldout_rel",
        evaluation_event_id: optionEventIdFor("idem_dec_recall_rel"),
      },
      merge_lineage: null,
    });
    expect(cap.procedural!.eligibility.settlement_ref).toBe(cap.procedural!.evaluation!.settlement_ref);
    expect(cap.procedural!.justification_refs).toContain(cap.procedural!.evaluation!.settlement_ref);

    // Metadata only: no implementation/package bodies, mandate/budget bodies, or actor/principal identity.
    const projected = JSON.stringify(first);
    for (const forbidden of fixture.forbidden_projection_strings) expect(projected).not.toContain(forbidden);
    const keys = collectKeys(cap);
    for (const forbidden of fixture.forbidden_projection_keys) expect(keys.has(forbidden)).toBe(false);
    expect(first.reference_text).toContain("non-instructional");
    expect(first.reference_text).toContain("record_class: released_procedural");
    expect(first.reference_text).toContain("execution_authority: none");

    // LIFE-05: revoke → the replayed message drops the capability (no stale stored status) and the next recall excludes it.
    expect((await revokeCapability(released.option.option_id, "recall-arbiter", "recall revoke visibility")).gate).toBe("pass");
    const replay = await memoryRecall(request);
    expect(replay.reused).toBe(true);
    expect(replay.recall_id).toBe(first.recall_id);
    expect(capabilityItems(replay)).toHaveLength(0);
    expect(replay.reference_text).not.toContain("released_procedural");
    expect(capabilityItems(await memoryRecall({ ...request, message_id: "msg-2" }))).toHaveLength(0);
    // allow_history never resurrects revoked capabilities into Recall; history stays in the S2 history projection.
    expect(capabilityItems(await memoryRecall({ ...request, message_id: "msg-3", allow_history: true }))).toHaveLength(0);
    const history = await listCapabilityHistory(released.option.option_id);
    expect(history).toHaveLength(1);
    expect(history[0]!.asset_status).toBe("revoked");

    // Out-of-scope capability is visible only in its own namespace.
    const foreignCaps = capabilityItems(await memoryRecall({ query: "recall ledger reader", namespace: fixture.namespaces.out_of_scope, include_procedural: true }))
      .filter((item) => ownIds.has(item.procedural!.option_id));
    expect(foreignCaps.map((item) => item.procedural?.option_id)).toEqual([foreign.option.option_id]);
  });

  it("LIFE-12 & LIFE-13: mixed declarative and procedural items share a source but not class, authority, or J; lifecycle meta facts are never declarative recall", async () => {
    const ns = fixture.namespaces.in_scope;
    const sourceRef = "trajectory://stage-a-recall/mixed-episode";
    const bundle = makeBundle({ suffix: "mixed", namespace: ns, piRef: "recall-note-mixed@v1", claim: "Mixed porcelain note reader" });
    await releaseCapability(bundle, { suffix: "mixed", sourceRef, capabilityKey: "cap_recall_mixed" });
    const fact = await memory_set({
      predicate: "note_location",
      args: ["mixed_porcelain", "notes_dir"],
      claim: "Mixed porcelain notes live in the notes directory",
      layer: "knowledge",
      jPremiseIds: [],
      epsType: "confidence",
      epsValue: 0.9,
      epsSource: "verified-fixture",
      linSource: sourceRef,
      linVersion: "1.0",
      linActor: "vitest",
      verify: "nu-gate",
    });
    expect(fact.gate).toBe("pass");

    const result = await memoryRecall({ query: "mixed porcelain note", namespace: ns, include_memorycore: true, include_procedural: true });
    const facts = result.items.filter((item) => item.kind === "fact");
    const caps = capabilityItems(result).filter((item) => item.procedural!.capability_key === "cap_recall_mixed");
    expect(facts.map((item) => item.text)).toContain("Mixed porcelain notes live in the notes directory");
    expect(caps).toHaveLength(1);

    // Shared source reference …
    const declarative = facts.find((item) => item.text.startsWith("Mixed porcelain"))!;
    expect(declarative.source_ref).toBe(sourceRef);
    expect(caps[0]!.source_ref).toBe(sourceRef);
    // … but distinct classes, and the declarative item carries no procedural status or authority.
    expect(declarative.record_class).toBe(fixture.record_classes.fact_in);
    expect(declarative.procedural).toBeUndefined();
    expect(caps[0]!.record_class).toBe(fixture.record_classes.released_capability);
    // Source links stay distinct from J: the source ref and the release ref are not justification records.
    const procedural = caps[0]!.procedural!;
    expect(procedural.justification_refs.length).toBeGreaterThan(0);
    expect(procedural.justification_refs).not.toContain(sourceRef);
    expect(procedural.justification_refs).not.toContain(procedural.release_ref);
    expect(procedural.source_links.source_episode_ids.some((id) => procedural.justification_refs.includes(id))).toBe(false);

    // Lifecycle governance rows (layer "meta") are bookkeeping, never declarative memories (even with history).
    for (const allow_history of [false, true]) {
      const meta = await memoryRecall({ query: "active_release cap_recall_mixed candidate_register capability_settle", namespace: ns, include_memorycore: true, allow_history });
      const leaked = meta.items.filter((item) => item.kind === "fact" && /^(active_release|candidate_register|candidate_approve|capability_settle|capability_revoke|demotion_index)\(/.test(item.text));
      expect(leaked).toEqual([]);
    }
  });

  it("LIFE-14 & LIFE-18: a lineage-preserving version replaces its parent in Recall and exposes parent/origin lineage without duplicates", async () => {
    const ns = fixture.namespaces.in_scope;
    const v1 = makeBundle({ suffix: "lin1", namespace: ns, piRef: "recall-note-lineage@v1", claim: "Lineage quartz note reader" });
    await releaseCapability(v1, { suffix: "lin1", sourceRef: "trajectory://stage-a-recall/lineage-v1", capabilityKey: "cap_recall_lineage" });
    const v2 = makeBundle({
      suffix: "lin2",
      namespace: ns,
      piRef: "recall-note-lineage@v1",
      claim: "Lineage quartz note reader",
      version: "2.0",
      subtaskId: v1.subtask.subtask_id,
      parentOptionId: v1.option.option_id,
      parentVersion: "1.0",
      originEventId: "opt_evt_recall_lineage_v2",
    });
    await releaseCapability(v2, { suffix: "lin2", sourceRef: "trajectory://stage-a-recall/lineage-v2", capabilityKey: "cap_recall_lineage" });

    // Keyword recall is partial-match, so other "note" capabilities may also score; scope to this capability key.
    const caps = capabilityItems(await memoryRecall({ query: "lineage quartz note", namespace: ns, include_procedural: true }))
      .filter((item) => item.procedural!.capability_key === "cap_recall_lineage");
    // active_release selects exactly one version per capability key; the superseded parent is not recalled.
    expect(caps).toHaveLength(1);
    expect(caps[0]!.procedural).toMatchObject({
      option_id: v2.option.option_id,
      lin_version: "2.0",
      pi_ref: "recall-note-lineage@v1",
      lineage: { parent_option_id: v1.option.option_id, parent_version: "1.0", origin_event_id: "opt_evt_recall_lineage_v2" },
      source_links: { source_ref: "trajectory://stage-a-recall/lineage-v2" },
    });
    expect(caps[0]!.memory_uri).toBe(`capability://cap_recall_lineage/${v2.option.option_id}@2.0`);
    // The immutable parent remains in S2 history, unchanged.
    const parentHistory = await listCapabilityHistory(v1.option.option_id);
    expect(parentHistory).toHaveLength(1);
    expect(parentHistory[0]!.lin_version).toBe("1.0");
  });

  it("DEL-02 recall (0.6.0): a policy_auto release shows standing-policy references only, never the policy body or engine identity", async () => {
    const ns = fixture.namespaces.in_scope;
    const piRef = "recall-note-delegated@v1";
    const key = "cap_recall_delegated";
    // A trusted implementation is first released under operator approval …
    const base = makeBundle({ suffix: "del1", namespace: ns, piRef, claim: "Delegated amber note reader" });
    await releaseCapability(base, { suffix: "del1", sourceRef: `${SKILL_DIR}/SKILL.md`, capabilityKey: key });
    const operatorView = capabilitiesByKey(await memoryRecall({ query: "delegated amber reader", namespace: ns, include_procedural: true }), [key]);
    expect(operatorView.get(key)!.approval).toEqual({
      approval_kind: "operator",
      approval_ref: "host_event://stage-a-recall/appr-del1",
      standing_policy_id: null,
      standing_policy_version: null,
    });

    // … then a lineage-preserving reuse is approved, settled, and released by a standing policy.
    const policy: StandingPolicyReference = {
      policy_id: "standing_recall_note_reuse",
      policy_version: "1.0.0",
      issuer_ref: OPERATOR,
      namespace: ns,
      principal_id: null,
      task_family: deriveCandidateTaskFamily(SKILL_TASK_SIGNATURE)!,
      procedure_family: deriveCandidateProcedureFamily(base.option)!,
      allowed_effects: ["read"],
      budget: { unit: "steps", limit: 20 },
      permitted_transitions: ["approval_registration", "settlement_release"],
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      revoked_at: null,
    };
    expect((await recordStandingMandatePolicy({ policy })).gate).toBe("pass");
    const v2 = makeBundle({
      suffix: "del2",
      namespace: ns,
      piRef,
      claim: "Delegated amber note reader",
      version: "2.0",
      subtaskId: base.subtask.subtask_id,
      parentOptionId: base.option.option_id,
      parentVersion: "1.0",
      originEventId: optionEventIdFor("idem_dec_recall_del1"),
    });
    await releaseCapability(v2, {
      suffix: "del2",
      sourceRef: "trajectory://stage-a-recall/delegated-v2",
      capabilityKey: key,
      policyAuto: { policyId: policy.policy_id, policyVersion: policy.policy_version },
    });

    const result = await memoryRecall({ query: "delegated amber reader", namespace: ns, include_procedural: true });
    const caps = capabilitiesByKey(result, [key]);
    expect(caps.size).toBe(1);
    expect(caps.get(key)).toMatchObject({
      option_id: v2.option.option_id,
      lin_version: "2.0",
      declared_effects: ["read"],
      approval: {
        approval_kind: "policy_auto",
        approval_ref: "host_event://stage-a-recall/appr-del2",
        standing_policy_id: "standing_recall_note_reuse",
        standing_policy_version: "1.0.0",
      },
      lineage: { parent_option_id: base.option.option_id, parent_version: "1.0" },
    });
    // Neither the standing policy body (issuer, budget, transitions, expiry) nor the policy-engine actor is projected.
    expectMetadataOnly(result);

    // S2 history fixtures: both versions keep their approval form and lineage; only v2 holds the active release.
    const [baseHistory] = await listCapabilityHistory(base.option.option_id);
    const [v2History] = await listCapabilityHistory(v2.option.option_id);
    expect(baseHistory).toMatchObject({
      asset_status: "settled",
      active_release_id: null,
      approval_kind: "operator",
      standing_policy_id: null,
      lin_version: "1.0",
    });
    expect(v2History).toMatchObject({
      asset_status: "settled",
      active_release_id: caps.get(key)!.release_ref,
      approval_kind: "policy_auto",
      standing_policy_id: "standing_recall_note_reuse",
      standing_policy_version: "1.0.0",
      parent_option_id: base.option.option_id,
      parent_version: "1.0",
      lin_version: "2.0",
    });
    for (const entry of [baseHistory!, v2History!]) {
      expect(entry.events.map((event) => event.action)).toEqual(expect.arrayContaining(["candidate_approve", "candidate_register", "capability_settle", "active_release"]));
      const serialized = JSON.stringify(entry);
      for (const body of ["readFileSync", "readDeclaredNoteValue", "Read-Only Note Skill Fixture", "permitted_transitions", "issuer_ref"]) {
        expect(serialized).not.toContain(body);
      }
    }
    // The superseded v1 release fact is archived, so history reports no active release for it.
    expect(baseHistory!.events.filter((event) => event.action === "active_release").map((event) => event.status)).toEqual(["archived"]);
  });

  it("LIFE-16 & LIFE-17 recall: a natural-language Option is projected with its exact policy version and hash, and recall never runs the policy", async () => {
    const ns = fixture.namespaces.in_scope;
    const piRef = "policy_recall_cobalt@v1";
    const key = "cap_recall_nl";
    const pkg = makeRecallPolicyPackage({ policyId: "pol_recall_cobalt", piRef, namespace: ns, sourceEpisode: "ep_recall_nl_src" });
    const bundle = makeBundle({ suffix: "nl", namespace: ns, piRef, claim: "Cobalt lineage repair policy", version: "0.1.0", fulfillment: "natural_language" });
    try {
      await releaseCapability(bundle, { suffix: "nl", sourceRef: "ep_recall_nl_src", capabilityKey: key, policyPackage: pkg });
      const eventsBefore = (await client.listOptionEventsByOptionId(bundle.option.option_id)).rows.length;
      expect(eventsBefore).toBe(1);

      const result = await memoryRecall({ query: "cobalt lineage repair policy", namespace: ns, include_procedural: true });
      const caps = capabilitiesByKey(result, [key]);
      expect(caps.get(key)).toMatchObject({
        option_id: bundle.option.option_id,
        fulfillment: "natural_language",
        pi_type: "natural_language",
        pi_ref: piRef,
        policy_version: "0.1.0",
        package_hash: pkg.provenance.normalized_policy_hash,
        declared_effects: ["planner_ask_only"],
        execution_authority: "none",
        source_links: { source_kind: "trajectory", source_ref: "ep_recall_nl_src", source_episode_ids: ["ep_recall_nl_src"] },
      });
      expect(result.reference_text).toContain("fulfillment: natural_language");
      expect(result.reference_text).toContain("execution_authority: none");
      // The policy text, condition, scope, and compatible actions are never copied into Recall.
      expect(JSON.stringify(result)).not.toContain(pkg.policy_text);
      expect(JSON.stringify(result)).not.toContain(pkg.condition);
      expectMetadataOnly(result);
      // LIFE-17 (read side): recall is reference data only; it never invokes NL fulfillment or any tool.
      expect((await client.listOptionEventsByOptionId(bundle.option.option_id)).rows.length).toBe(eventsBefore);
    } finally {
      unregisterControlledNlFulfillmentHandler(piRef);
    }
  });

  it("LIFE-19 & LIFE-20 recall: scoped demotion removes only the dependent capability, and rejected or valid propagation never changes the others' annotations", async () => {
    const ns = fixture.namespaces.in_scope;
    const ruleId = "R_recall_dep";
    expect((await registerRule({
      rule_id: ruleId,
      horn_body: "recall_dep_premise(X, Y)",
      horn_head: "recall_dep_derived(X, Y)",
      opt_i: {},
      opt_pi: {},
      opt_beta: {},
      layer: "rule",
      lin_source: "stage-a-recall-test",
      lin_version: "1.0",
      lin_theta: null,
      lin_actor: "vitest",
      status: "in",
    })).gate).toBe("pass");
    const fact = (predicate: string, arg: string, premises: string[] = []) => memory_set({
      predicate,
      args: ["recall_garnet", arg],
      claim: `${predicate}(recall_garnet, ${arg})`,
      layer: "knowledge",
      jPremiseIds: premises,
      ...(premises.length ? { jRuleId: ruleId } : {}),
      epsType: "confidence",
      epsValue: 0.9,
      epsSource: "test",
      linSource: "stage-a-recall-test",
      linVersion: "1.0",
      linActor: "vitest",
      verify: "unit",
    });
    const root = await fact("recall_dep_premise", "root_bad");
    const alternative = await fact("recall_dep_premise", "alt_valid");
    const single = await fact("recall_dep_derived", "single", [root.id]);
    const withAlt = await fact("recall_dep_derived", "with_alt", [root.id]);
    await client.putJustifications([
      { id: "just_recall_single", derived_id: single.id, premise_ids: [root.id], rule_id: ruleId, active: true, derivation_ts: 1700004000 },
      { id: "just_recall_with_alt", derived_id: withAlt.id, premise_ids: [root.id], rule_id: ruleId, active: true, derivation_ts: 1700004001 },
      { id: "just_recall_with_alt_2", derived_id: withAlt.id, premise_ids: [alternative.id], rule_id: ruleId, active: true, derivation_ts: 1700004002 },
    ]);

    const dep = makeBundle({ suffix: "dem_dep", namespace: ns, piRef: "recall-note-dem-dep@v1", claim: "Garnet demotion dependent reader", premiseIds: [single.id] });
    const alt = makeBundle({ suffix: "dem_alt", namespace: ns, piRef: "recall-note-dem-alt@v1", claim: "Garnet demotion alternative reader", premiseIds: [withAlt.id] });
    const unrel = makeBundle({ suffix: "dem_unrel", namespace: ns, piRef: "recall-note-dem-unrel@v1", claim: "Garnet demotion unrelated reader" });
    const keys = ["cap_recall_dem_dep", "cap_recall_dem_alt", "cap_recall_dem_unrel"] as const;
    await releaseCapability(dep, { suffix: "dem_dep", sourceRef: `${SKILL_DIR}/SKILL.md`, capabilityKey: keys[0] });
    await releaseCapability(alt, { suffix: "dem_alt", sourceRef: `${SKILL_DIR}/SKILL.md`, capabilityKey: keys[1] });
    await releaseCapability(unrel, { suffix: "dem_unrel", sourceRef: `${SKILL_DIR}/SKILL.md`, capabilityKey: keys[2] });

    const recallGarnet = async () => {
      const result = await memoryRecall({ query: "garnet demotion reader", namespace: ns, include_procedural: true });
      expectMetadataOnly(result);
      return capabilitiesByKey(result, keys);
    };
    const before = await recallGarnet();
    expect([...before.keys()].sort()).toEqual([...keys].sort());

    // LIFE-20: generated rules, R4, and authority-expanding propagation are blocked and change nothing in Recall.
    for (const attempt of [
      { generated: true },
      { rule_id: "R4" },
      { authority_effects: { expands_mandate: true } },
      { authority_effects: { transfers_support: true } },
    ]) {
      const blocked = await propagateCapabilityDemotion({ premise_fact_id: root.id, actor: "recall-arbiter", reason: "blocked attempt", ...attempt });
      expect(blocked.gate, JSON.stringify(attempt)).toBe("blocked");
    }
    expect(await recallGarnet()).toEqual(before);

    // LIFE-19: a valid scoped contradiction demotes only the explicitly dependent capability.
    const propagated = await propagateCapabilityDemotion({ premise_fact_id: root.id, actor: "recall-arbiter", reason: "premise contradicted" });
    expect(propagated.gate).toBe("pass");
    expect(propagated.demoted_option_ids).toEqual([dep.option.option_id]);
    expect(propagated.preserved_by_alternative_justification_ids).toContain(withAlt.id);

    const after = await recallGarnet();
    expect([...after.keys()].sort()).toEqual([keys[1], keys[2]].sort());
    // Preserved and unrelated capabilities keep byte-identical annotations: no effect, approval, version, or authority change.
    expect(after.get(keys[1])).toEqual(before.get(keys[1]));
    expect(after.get(keys[2])).toEqual(before.get(keys[2]));

    // The demoted capability's reason is preserved in S2 history, not recalled as a suggestion.
    const history = await listCapabilityHistory(dep.option.option_id);
    expect(history.map((entry) => entry.asset_status)).toEqual(["revoked"]);
    expect(history[0]!.events.some((event) => event.action === "demotion_index" && event.args.join(" ").includes(`scoped_contradiction:${root.id}`))).toBe(true);
  });

  it("Source/revision-chain queries: declarative recall exposes evidence backlinks, J, and ≺ separately (package-manager scenario)", async () => {
    const ns = "stage-a-recall-docs";
    const v1 = await captureDailyMemory({
      text: "Project decision: the recall fixture uses pnpm as its package manager.",
      namespace: ns,
      source_ref: "session-recall-a",
      idempotency_key: "recall-pm-v1",
    });
    const chunkV1 = v1.chunkVersionIds[0]!;
    const fact = await memory_set({
      predicate: "recall_package_manager",
      args: ["recall_fixture", "pnpm"],
      claim: "Recall fixture package manager is pnpm",
      layer: "knowledge",
      jPremiseIds: [],
      epsType: "confidence",
      epsValue: 0.9,
      epsSource: "verified-fixture",
      linSource: "session-recall-a",
      linVersion: "1.0",
      linActor: "vitest",
      verify: "nu-gate",
    });
    expect(fact.gate).toBe("pass");
    const link = await linkFactToChunk({ fact_id: fact.id, chunk_version_id: chunkV1, relation: "source" });
    expect(link.gate).toBe("pass");
    const v2 = await reviseDailyMemory({
      text: "Project decision revised: the recall fixture now uses yarn as its package manager.",
      namespace: ns,
      source_ref: "session-recall-b",
      idempotency_key: "recall-pm-v2",
      supersedes: v1.id,
    });
    const chunkV2 = v2.chunkVersionIds[0]!;
    const expectedChain = [
      { document_id: v1.id, status: "superseded" },
      { document_id: v2.id, status: "active" },
    ];

    const result = await memoryRecall({ query: "recall fixture package manager", namespace: ns, include_memorycore: true, allow_history: true, top_k: 20 });
    // Fact item: evidence backlink to the (now superseded) source chunk, J kept separate, no ≺ events yet.
    const factItem = result.items.find((item) => item.kind === "fact" && item.declarative?.fact_id === fact.id)!;
    expect(Object.keys(factItem.declarative!).sort()).toEqual([...fixture.required_declarative_lineage_keys].sort());
    expect(factItem.declarative).toMatchObject({
      source_links: [{
        link_ref: link.id,
        relation: "source",
        chunk_version_id: chunkV1,
        document_id: v1.id,
        memory_uri: `md://${v1.id}#${chunkV1}`,
        document_status: "superseded",
      }],
      justification: { premise_ids: [] },
      revision_chain: [],
    });
    expect(factItem.declarative!.justification.premise_ids).not.toContain(link.id);
    expect(factItem.declarative!.justification.premise_ids).not.toContain(chunkV1);

    // Chunk items: both versions carry the same ≺ chain; only the cited chunk has the fact backlink.
    const chunkItem = (id: string) => result.items.find((item) => item.kind === "chunk" && item.document?.chunk_version_id === id)!;
    for (const id of [chunkV1, chunkV2]) {
      expect(Object.keys(chunkItem(id).document!).sort()).toEqual([...fixture.required_document_lineage_keys].sort());
      expect(chunkItem(id).document!.revision_chain).toMatchObject(expectedChain);
    }
    expect(chunkItem(chunkV1).document!.fact_backlinks).toEqual([{ link_ref: link.id, fact_id: fact.id, relation: "source" }]);
    expect(chunkItem(chunkV2).document!.fact_backlinks).toEqual([]);

    // Exported queries agree with the annotations and stay inside the namespace.
    expect(await getDocumentRevisionChain(v1.id, ns)).toMatchObject(expectedChain);
    expect(await getDocumentRevisionChain(v2.id, ns)).toMatchObject(expectedChain);
    expect(await getDocumentRevisionChain(v1.id, "stage-a-recall-elsewhere")).toEqual([]);
    expect(await listChunkFactBacklinks(chunkV1, ns)).toEqual([{ link_ref: link.id, fact_id: fact.id, relation: "source" }]);
    expect(await listChunkFactBacklinks(chunkV1, "stage-a-recall-elsewhere")).toEqual([]);
    expect(await getFactLineage(fact.id, ns)).toEqual(factItem.declarative);
    expect((await getFactLineage(fact.id, "stage-a-recall-elsewhere"))!.source_links).toEqual([]);

    // ≺ on the fact itself: retract and restore are recorded oldest first, without the acting identity.
    expect((await memory_retract(fact.id, { actor: "recall-reviser-identity" })).gate).toBe("pass");
    expect((await restoreFact(fact.id, { actor: "recall-reviser-identity" })).gate).toBe("pass");
    const lineage = (await getFactLineage(fact.id, ns))!;
    expect(lineage.revision_chain.map((entry) => entry.action)).toEqual(["retract", "restore"]);
    expect(lineage.revision_chain.every((entry) => entry.root_ref === fact.id)).toBe(true);
    expect(JSON.stringify(lineage)).not.toContain("recall-reviser-identity");
    // Revision rows are bookkeeping (layer "meta"): they have no declarative lineage of their own.
    expect(await getFactLineage(lineage.revision_chain[0]!.revision_ref, ns)).toBeNull();
  });

  it("LIFE-18 recall: a released policy merge exposes exact parent policies, material changes, deduplicated source episodes, and its reevaluation; the unreleased merge is never recalled", async () => {
    const ns = fixture.namespaces.in_scope;
    const piRef = "policy_recall_merged@v2";
    const key = "cap_recall_merged";
    const parentA = makeRecallPolicyPackage({ policyId: "pol_recall_merge_a", piRef, namespace: ns, sourceEpisode: "ep_recall_m1", sourceEpisodes: ["ep_recall_m1", "ep_recall_mshared"] });
    const parentB = makeRecallPolicyPackage({ policyId: "pol_recall_merge_b", piRef, namespace: ns, sourceEpisode: "ep_recall_m2", sourceEpisodes: ["ep_recall_m2", "ep_recall_mshared"] });
    const merged = makeRecallPolicyPackage({
      policyId: "pol_recall_merged",
      piRef,
      namespace: ns,
      sourceEpisode: "ep_recall_m1",
      sourceEpisodes: ["ep_recall_m1", "ep_recall_m2", "ep_recall_mshared"],
      version: "0.2.0",
      parentPolicyRefs: [
        { policy_id: "pol_recall_merge_a", version: "0.1.0" },
        { policy_id: "pol_recall_merge_b", version: "0.1.0" },
      ],
    });
    const bundle = makeBundle({ suffix: "merge", namespace: ns, piRef, claim: "Merged sapphire lineage policy", version: "0.2.0", fulfillment: "natural_language" });
    const packageRef = "pkg://pol_recall_merged@0.2.0";
    const proposal = await proposePolicyMerge({
      parent_packages: [parentA, parentB],
      merged_package: merged,
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: packageRef,
      evidence_mode: "sidecar",
      namespace: ns,
      idempotency_key: "idem_recall_merge",
    });
    // Each parent's trajectory_scope.proximity names its own episodes, so the merge is a material change that
    // requires reevaluation; the native held-out run below is that reevaluation before any release.
    expect(proposal).toMatchObject({ gate: "pass", requires_reevaluation: true, material_changes: ["trajectory_scope"] });

    const query = { query: "merged sapphire lineage policy", namespace: ns, include_procedural: true };
    // A proposed merge is a candidate: never recalled.
    expect(capabilitiesByKey(await memoryRecall(query), [key]).size).toBe(0);

    try {
      await releaseCapability(bundle, {
        suffix: "merge",
        sourceRef: "unused-for-existing-candidate",
        capabilityKey: key,
        policyPackage: merged,
        existingCandidateId: proposal.candidate_id,
        packageRef,
      });
      const result = await memoryRecall(query);
      const cap = capabilitiesByKey(result, [key]).get(key)!;
      expect(cap).toMatchObject({
        fulfillment: "natural_language",
        policy_id: "pol_recall_merged",
        policy_version: "0.2.0",
        package_hash: merged.provenance.normalized_policy_hash,
        merge_lineage: {
          parent_policies: [
            { policy_id: "pol_recall_merge_a", policy_version: "0.1.0" },
            { policy_id: "pol_recall_merge_b", policy_version: "0.1.0" },
          ],
          material_changes: ["trajectory_scope"],
          requires_reevaluation: true,
        },
        evaluation: { learning_run_id: "lrun_recall_merge", evaluation_episode_id: "ep_recall_heldout_merge" },
        source_links: { candidate_id: proposal.candidate_id, source_kind: "trajectory", evidence_mode: "sidecar" },
      });
      // The shared episode appears once: deduplicated support, never double counted.
      // The merge marker is lineage, not an observed episode, so it is not listed as one; the held-out episode is not a source.
      expect(cap.source_links.source_episode_ids).toEqual(["ep_recall_m1", "ep_recall_m2", "ep_recall_mshared"]);
      expect(cap.source_links.source_ref).toBe("merge:pol_recall_merge_a@0.1.0+pol_recall_merge_b@0.1.0");
      expectMetadataOnly(result);
    } finally {
      unregisterControlledNlFulfillmentHandler(piRef);
    }
  });

  it("LIFE-12, LIFE-13 & LIFE-15 recall: prompt-only, partial mixed, hash-mismatched, sidecar-only, and rejected candidates never reach Recall", async () => {
    const ns = fixture.namespaces.in_scope;
    const sourceRef = `${SKILL_DIR}/SKILL.md`;
    const bundles = Object.fromEntries(["prompt", "mixed", "hash", "sidecar", "rejected"].map((name) => [
      name,
      makeBundle({ suffix: `neg_${name}`, namespace: ns, piRef: `recall-note-neg-${name}@v1`, claim: `Negative onyx ${name} reader` }),
    ])) as Record<"prompt" | "mixed" | "hash" | "sidecar" | "rejected", Bundle>;

    // Prompt response alone cannot approve (LIFE-13: observed/prompt-approved candidates are not active).
    const promptCandidate = await admitCandidate(bundles.prompt, { suffix: "neg_prompt", sourceRef, until: "proposed" });
    expect((await approveProceduralCandidate({
      candidate_id: promptCandidate,
      actor: "user-prompt",
      approval_ref: "prompt_resp_recall_neg",
      prompt_response_only: true,
    })).gate).toBe("blocked");

    // Partial mixed admission (LIFE-12): reconcile_required, never a half-registered capability.
    const mixedCandidate = await admitCandidate(bundles.mixed, { suffix: "neg_mixed", sourceRef, until: "approved" });
    expect((await registerApprovedCandidate({
      candidate_id: mixedCandidate,
      package_hash: packageHash,
      mandate: makeMandate([bundles.mixed.option.option_id]),
      mixed_declarative_fact_id: "fact_missing_recall_companion",
    })).gate).toBe("reconcile_required");

    // Package mismatch (LIFE-15): registration blocks.
    const hashCandidate = await admitCandidate(bundles.hash, { suffix: "neg_hash", sourceRef, until: "approved" });
    expect((await registerApprovedCandidate({
      candidate_id: hashCandidate,
      package_hash: sha256Hex("tampered recall package"),
      mandate: makeMandate([bundles.hash.option.option_id]),
    })).gate).toBe("blocked");

    // Sidecar-only evaluation and rejected verification (LIFE-15): settlement blocks, so nothing can be released.
    const sidecarCandidate = await admitCandidate(bundles.sidecar, { suffix: "neg_sidecar", sourceRef, until: "registered" });
    const sidecarEval = await evaluateCapability(bundles.sidecar, sidecarCandidate, { suffix: "neg_sidecar", sourceRef });
    expect((await settleCapability({
      option_id: bundles.sidecar.option.option_id,
      learning_run: {
        ...sidecarEval.run,
        evaluation_evidence_mode: "sidecar",
        audits: sidecarEval.run.audits.map((audit) => ({ ...audit, evidence_mode: "sidecar" as const })),
      },
      source_episode_ids: [sidecarEval.sourceEpisode],
      ...sidecarEval.settleApproval,
    })).gate).toBe("blocked");
    const rejectedCandidate = await admitCandidate(bundles.rejected, { suffix: "neg_rejected", sourceRef, until: "registered" });
    const rejectedEval = await evaluateCapability(bundles.rejected, rejectedCandidate, { suffix: "neg_rejected", sourceRef });
    expect((await settleCapability({
      option_id: bundles.rejected.option.option_id,
      learning_run: {
        ...rejectedEval.run,
        audits: rejectedEval.run.audits.map((audit) => ({ ...audit, status: "contradictory" as const })),
        outcome: { ...rejectedEval.run.outcome, status: "failure" },
      },
      source_episode_ids: [rejectedEval.sourceEpisode],
      ...rejectedEval.settleApproval,
    })).gate).toBe("blocked");
    for (const bundle of [bundles.sidecar, bundles.rejected]) {
      expect((await activateCapabilityRelease({ option_id: bundle.option.option_id, capability_key: "cap_recall_negative", actor: "recall-arbiter" })).gate).toBe("blocked");
    }

    const ownIds = new Set(Object.values(bundles).map((bundle) => bundle.option.option_id));
    for (const allow_history of [false, true]) {
      const result = await memoryRecall({ query: "negative onyx reader", namespace: ns, include_procedural: true, include_memorycore: true, allow_history, top_k: 20 });
      expect(capabilityItems(result).filter((item) => ownIds.has(item.procedural!.option_id))).toEqual([]);
      // No candidate surfaces as a declarative memory either.
      expect(result.items.filter((item) => item.kind === "fact" && item.text.startsWith("Negative onyx"))).toEqual([]);
    }
  });

  it("LIFE-05 on isolated RocksDB: recall follows release and revoke across restarts with no stale stored status", async () => {
    await mkdir(resolve(".data"), { recursive: true });
    const rocksDir = await mkdtemp(resolve(".data/stage-a-recall-"));
    const ns = fixture.namespaces.in_scope;
    const bundle = makeBundle({ suffix: "rocks", namespace: ns, piRef: "recall-note-rocks@v1", claim: "Rocks basalt note reader" });
    const request = { query: "rocks basalt reader", namespace: ns, include_procedural: true, session_id: "sess-rocks", message_id: "msg-rocks-1" };
    let server: { endpoint: string; stop: () => Promise<void> } | undefined;
    try {
      server = await startRocksServer(rocksDir, true);
      setMemoryClient(new MnesticClient({ endpoint: server.endpoint }));
      await registerRecallPlanner();
      await releaseCapability(bundle, { suffix: "rocks", sourceRef: "trajectory://stage-a-recall/rocks", capabilityKey: "cap_recall_rocks" });
      const first = await memoryRecall(request);
      expect(capabilityItems(first).map((item) => item.procedural!.option_id)).toEqual([bundle.option.option_id]);

      // Restart: the persisted release is still live, and the stored recall replays consistently.
      await server.stop();
      server = await startRocksServer(rocksDir, false);
      const restarted = new MnesticClient({ endpoint: server.endpoint });
      setMemoryClient(restarted);
      const replayed = await memoryRecall(request);
      expect(replayed).toMatchObject({ reused: true, recall_id: first.recall_id });
      expect(capabilityItems(replayed).map((item) => item.procedural!.option_id)).toEqual([bundle.option.option_id]);

      // Revoke, restart again: neither the stored replay nor a new recall shows the revoked capability.
      const beforeRevoke = await assetCounts(restarted);
      expect((await revokeCapability(bundle.option.option_id, "recall-arbiter", "rocks revoke visibility")).gate).toBe("pass");
      await server.stop();
      server = await startRocksServer(rocksDir, false);
      const afterRestart = new MnesticClient({ endpoint: server.endpoint });
      setMemoryClient(afterRestart);
      const counts = await assetCounts(afterRestart);
      expect(capabilityItems(await memoryRecall(request))).toHaveLength(0);
      expect(capabilityItems(await memoryRecall({ ...request, message_id: "msg-rocks-2" }))).toHaveLength(0);
      // Recall itself never writes lifecycle shadow rows (only revoke's own governance facts were added before).
      expect(await assetCounts(afterRestart)).toEqual(counts);
      expect(counts.options).toBe(beforeRevoke.options);
      expect(counts.models).toBe(beforeRevoke.models);
      const history = await listCapabilityHistory(bundle.option.option_id);
      expect(history.map((entry) => entry.asset_status)).toEqual(["revoked"]);
    } finally {
      await server?.stop();
      setMemoryClient(client);
      await rm(rocksDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });
});
