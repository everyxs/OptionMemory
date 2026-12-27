import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import {
  activateCapabilityRelease,
  approveProceduralCandidate,
  computeSkillPackageHash,
  deriveCandidateProcedureFamily,
  deriveCandidateTaskFamily,
  identifyProceduralCandidate,
  recordHostApprovalEvidence,
  recordStandingMandatePolicy,
  registerApprovedCandidate,
  revokeCapability,
  revokeStandingMandatePolicy,
  rollbackCapabilityRelease,
  settleCapability,
} from "../src/api/procedural-candidates";
import {
  listActiveCapabilityMetadata,
  listCapabilityHistory,
} from "../src/api/capability-read";
import { executeOptionMemoryTool } from "../src/api/tool-executor";
import { memory_set, setMemoryClient } from "../src/api/memory";
import { ensureMemoryWriteAssets } from "../src/api/memory-write-options";
import { registerPlanner } from "../src/api/planner-registry";
import { registerModel, registerOption, registerSubtask } from "../src/api/registry";
import { beginPlanRun, beginSubtaskExecution } from "../src/api/telemetry";
import { MnesticClient } from "../src/memory/mnesticClient";
import {
  type AuthorityBudget,
  type AuthorityEvidenceReference as ApprovalEvidence,
  type StandingPolicyReference as StandingMandatePolicy,
} from "../src/datastore/evidence-envelope";
import {
  computePredicateHash,
  deriveAuditId,
  deriveCandidateId,
  deriveVerdictKey,
  projectModelCalibration,
  sha256Hex,
  type LearningRun,
  type PrequentialAudit,
  type StateTransition,
} from "../src/runtime/learning-contracts";
import {
  OptionExecutor,
  optionEventIdFor,
  registerControlledOptionImplementation,
} from "../src/runtime/option-executor";
import { submitPlannerDecision } from "../src/runtime/planner";
import { TEST_ENDPOINT } from "./testServer";

const SKILL_DIR = "tests/fixtures/skills/read-only-note";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 9192;
  await new Promise<void>((res) => srv.close(() => res()));
  return port;
}

async function waitReady(port: number, deadlineMs = 15_000): Promise<void> {
  const start = Date.now();
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { method: "HEAD" });
      if (res.ok) return;
    } catch {
      // wait
    }
    if (Date.now() - start > deadlineMs) throw new Error(`mnestic not ready on :${port}`);
    await sleep(200);
  }
}

async function applyAllSchemas(port: number): Promise<void> {
  const files = (await readdir(resolve("schema"))).filter((f) => f.endsWith(".cozo")).sort();
  for (const file of files) {
    const text = await readFile(resolve("schema", file), "utf8");
    for (const block of text.split(/\r?\n\s*\r?\n/)) {
      if (!block.split(/\r?\n/).some((l) => l.trim() && !l.trim().startsWith("#"))) continue;
      const res = await fetch(`http://127.0.0.1:${port}/text-query`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ script: block }),
      });
      const data: any = await res.json().catch(() => null);
      if (data?.message?.includes("conflicts with an existing one") || data?.message?.includes("already exists")) continue;
      if (!res.ok || data?.ok === false) throw new Error(`${file}: ${data?.message ?? res.status}`);
    }
  }
}

async function startRocksServer(directory: string, applySchema = true): Promise<{ endpoint: string; stop: () => Promise<void> }> {
  const port = await freePort();
  const exe = resolve(process.platform === "win32" ? "target/debug/mnestic-mem-adapter.exe" : "target/debug/mnestic-mem-adapter");
  if (!existsSync(exe)) throw new Error(`mnestic binary missing: ${exe}`);
  const child: ChildProcess = spawn(exe, ["--engine", "rocksdb", "--data", directory, "--port", String(port)], { stdio: "ignore" });
  try {
    await waitReady(port);
    if (applySchema) await applyAllSchemas(port);
  } catch (err) {
    child.kill();
    throw err;
  }
  return {
    endpoint: `http://127.0.0.1:${port}/text-query`,
    stop: async () => {
      child.kill();
      await Promise.race([new Promise((res) => child.once("exit", res)), sleep(2000)]);
    },
  };
}

async function loadFixturePackage() {
  const skillMd = await readFile(resolve(SKILL_DIR, "SKILL.md"), "utf8");
  const scriptJs = await readFile(resolve(SKILL_DIR, "read-note.mjs"), "utf8");
  const files = [
    { relativePath: "SKILL.md", content: skillMd },
    { relativePath: "read-note.mjs", content: scriptJs },
  ];
  return {
    files,
    skillMd,
    contentHash: sha256Hex(skillMd),
    packageHash: computeSkillPackageHash(files),
  };
}

function makeSkillBundle(opts: {
  suffix: string;
  piRef?: string;
  version?: string;
  parentOptionId?: string | null;
  parentVersion?: string | null;
  originEventId?: string | null;
  subtaskId?: string;
}) {
  const subtaskId = opts.subtaskId ?? `subtask_life_${opts.suffix}`;
  const optionId = `opt_life_${opts.suffix}`;
  const modelId = `model_life_${opts.suffix}`;
  const version = opts.version ?? "1.0";
  const piRef = opts.piRef ?? "read-only-note@v1";
  const subtask = {
    subtask_id: subtaskId,
    goal: "Read one local note and return its declared value",
    context: { namespace: "stage-a-life", principal_id: null },
    status: "active",
    utility_queries: 0,
    lin_source: "stage-a-skill-fixture",
    lin_version: version,
    lin_theta: null,
    lin_actor: "stage-a-test",
  };
  const option = {
    option_id: optionId,
    claim: "Read one local note and return its declared value",
    layer: "option",
    option_type: "atomic" as const,
    template_id: null,
    i_preconditions: {},
    pi_type: "skill",
    pi_ref: piRef,
    pi_fallback: "none",
    beta_success: {},
    beta_output_schema: { type: "object", required: ["key", "value", "read_only"] },
    rule_ref: null,
    j_premise_ids: [],
    eps_type: "confidence",
    eps_value: 0.5,
    eps_source: "uncalibrated",
    lin_source: "stage-a-skill-fixture",
    lin_version: version,
    lin_theta: null,
    verify: "stage-a-governed",
    status: "probation",
    subtask_binding: subtaskId,
    model_binding: modelId,
    input_schema: {
      type: "object",
      required: ["note_value"],
      properties: { note_value: { type: "string" }, delay_ms: { type: "number" } },
    },
    created_at: 1700001000,
    parent_option_id: opts.parentOptionId ?? null,
    parent_version: opts.parentVersion ?? null,
    origin_event_id: opts.originEventId ?? null,
  };
  const model = {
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
    lin_source: "stage-a-skill-fixture",
    lin_version: version,
    lin_theta: null,
    lin_actor: "stage-a-test",
    verify: "stage-a-governed",
    reasoning_spec: null,
    evidence_spec: { required: ["real"] },
    evaluation_spec: null,
  };
  return { subtask, option, model };
}

function makeMandate(optionIds: string[], overrides: Record<string, unknown> = {}) {
  return {
    scope: {
      option_ids: optionIds,
      allowed_effects: ["execute", "read"],
      ...(overrides.scope as Record<string, unknown> | undefined),
    },
    policy_version: "stage-a-v0.6.0",
    source_actor: "operator://stage-a-life/owner",
    strength: "explicit" as const,
    mode: "enforce" as const,
    budget: { max_steps: 20, max_cost: 5, ...(overrides.budget as Record<string, unknown> | undefined) },
  };
}

async function issueOperatorApproval(input: {
  evidenceRef: string;
  actorRef?: string;
  candidateId: string;
  bundle: ReturnType<typeof makeSkillBundle>;
  packageHash: string;
  namespace?: string;
  principalId?: string | null;
  taskSignature?: Record<string, unknown>;
  effects?: string[];
  budget?: AuthorityBudget;
  transition?: "approval_registration" | "settlement_release";
}): Promise<{ actorRef: string; evidenceRef: string; evidence: ApprovalEvidence }> {
  const actorRef = input.actorRef ?? "operator://stage-a-life/owner";
  const taskSig = input.taskSignature ?? {
    goal: input.bundle.subtask.goal,
    applicable_scope: { allowed_effects: input.effects ?? ["read"] },
  };
  const evidence: ApprovalEvidence = {
    approval_kind: "operator",
    evidence_ref: input.evidenceRef,
    actor_ref: actorRef,
    transition: input.transition ?? "approval_registration",
    candidate_id: input.candidateId,
    candidate_version: input.bundle.option.lin_version,
    package_hash: input.packageHash,
    namespace: input.namespace ?? String((input.bundle.subtask.context as Record<string, unknown>).namespace ?? "stage-a-life"),
    principal_id:
      input.principalId !== undefined
        ? input.principalId
        : ((input.bundle.subtask.context as Record<string, unknown>).principal_id as string | null),
    task_family: deriveCandidateTaskFamily(taskSig)!,
    procedure_family: deriveCandidateProcedureFamily(input.bundle.option)!,
    effects: input.effects ?? ["read"],
    budget: input.budget ?? { unit: "steps", limit: 20 },
    policy_id: null,
    policy_version: null,
  };
  const rec = await recordHostApprovalEvidence({ evidence });
  expect(rec.gate).toBe("pass");
  return { actorRef, evidenceRef: input.evidenceRef, evidence };
}

function makeNativeLearningRun(input: {
  runId: string;
  candidateId: string;
  bundle: ReturnType<typeof makeSkillBundle>;
  approvalRef: string;
  optionEventId: string;
  evaluationEpisodeId: string;
  evaluationMode?: "real" | "sidecar" | "simulated";
  outcomeStatus?: "success" | "failure";
}): LearningRun {
  const predicateHash = computePredicateHash({
    expected_effects: [{ field: "read_only", op: "eq", value: true }],
    failure_evidence: [{ field: "error", op: "ne", value: null }],
  });
  const evalMode = input.evaluationMode ?? "real";
  const auditInput = {
    candidate_id: input.candidateId,
    candidate_version: input.bundle.option.lin_version,
    evaluation_episode_id: input.evaluationEpisodeId,
    selected_option_event_id: input.optionEventId,
    predicate_hash: predicateHash,
  };
  const audit: PrequentialAudit = {
    audit_id: deriveAuditId(auditInput),
    verdict_key: deriveVerdictKey({
      candidate_id: input.candidateId,
      candidate_version: input.bundle.option.lin_version,
      evaluation_episode_id: input.evaluationEpisodeId,
    }),
    ...auditInput,
    selected_option_id: input.bundle.option.option_id,
    compatibility_version: "compat-v0.1",
    evidence_mode: evalMode,
    status: input.outcomeStatus === "failure" ? "contradictory" : "supporting",
    provenance_refs: [input.optionEventId],
  };
  const expected: StateTransition = {
    pre_state_ref: "state_pre_note_01",
    anticipated_post_state: { read_only: true },
    actual_post_state: null,
    postconditions: ["note_value_returned"],
    invariants: ["no_disk_mutation"],
    critique_ref: null,
    drift_ref: null,
  };
  const observed: StateTransition = {
    ...expected,
    actual_post_state: { read_only: true },
  };
  return {
    learning_run_id: input.runId,
    candidate_id: input.candidateId,
    candidate_version: input.bundle.option.lin_version,
    evaluation_episode_id: input.evaluationEpisodeId,
    candidate: {
      candidate_kind: "concrete_option",
      subtask: input.bundle.subtask,
      option: input.bundle.option,
      model: input.bundle.model,
      premise_ids: [],
      package_ref: SKILL_DIR,
      approval_ref: input.approvalRef,
    },
    baseline_id: "stage-a-life-baseline",
    learning_evidence_mode: "sidecar",
    evaluation_evidence_mode: evalMode,
    learning_evidence_refs: ["ep_source_alpha"],
    held_out_evidence_refs: [input.evaluationEpisodeId],
    audits: [audit],
    expected_transition: expected,
    observed_transition: observed,
    outcome: {
      status: input.outcomeStatus ?? "success",
      independent_evidence_ref: input.optionEventId,
      generator_score: null,
    },
  };
}

describe("PR02A governed procedural lifecycle (LIFE-01..15)", () => {
  const client = new MnesticClient({ endpoint: TEST_ENDPOINT });
  const plannerId = "stage_a_life_planner";

  beforeAll(async () => {
    setMemoryClient(client);
    const readNoteImpl = async (args: Record<string, unknown>, ctx: { signal: AbortSignal }) => {
      if (typeof args.delay_ms === "number" && args.delay_ms > 0) {
        await sleep(args.delay_ms);
      }
      if (ctx.signal.aborted) throw new DOMException("aborted", "AbortError");
      return {
        output: { key: "declared", value: String(args.note_value), read_only: true },
        evaluation: { scalar_reward: null },
      };
    };
    registerControlledOptionImplementation("skill", "read-only-note@v1", readNoteImpl);
    registerControlledOptionImplementation("skill", "read-only-note-04@v1", readNoteImpl);
    registerControlledOptionImplementation("skill", "read-only-note-v2@v1", readNoteImpl);
    await registerPlanner({
      planner_id: plannerId,
      claim: "Stage A lifecycle test planner",
      layer: "planner",
      j_premise_ids: [],
      instructions_ref: "stage-a/life/v1",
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
  });

  it("LIFE-01 & LIFE-02: blocks unapproved candidates, propose_option bypass, and content_hash substitution", async () => {
    const pkg = await loadFixturePackage();
    const bundle = makeSkillBundle({ suffix: "01" });

    // Identify candidate (proposed, approval_ref=null, package_hash=null)
    const identified = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_life_01",
    });
    expect(identified).toMatchObject({ gate: "pass", reused: false });

    // Unapproved candidate cannot execute
    const execBlocked = await new OptionExecutor().execute({
      option_id: bundle.option.option_id,
      planner_event_id: "pe_life_01",
      idempotency_key: "idem_exec_life_01",
      mandate: makeMandate([bundle.option.option_id]),
    });
    expect(execBlocked.gate).toBe("blocked");
    expect(execBlocked.reason).toContain("option not found");

    // Unapproved candidate cannot register
    const unapprovedReg = await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([bundle.option.option_id]),
    });
    expect(unapprovedReg.gate).toBe("blocked");
    expect(unapprovedReg.reason).toContain("not approved");

    // LIFE-01: host-callable propose_option bypass is blocked for Skill-like and candidate options
    const bypassTool: any = await executeOptionMemoryTool("propose_option", {
      ...bundle.option,
      option_id: "opt_bypass_skill_01",
    });
    expect(bypassTool.gate).toBe("blocked");
    expect(bypassTool.reason).toContain("bypass");

    // Direct registerOption with pi_type="skill" and reserved non-atomic option_type/template_id are also blocked
    const directSkillReg = await registerOption(bundle.option);
    expect(directSkillReg.gate).toBe("blocked");
    const nonAtomicCand = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: bundle.subtask.goal },
      proposed_subtask: bundle.subtask,
      proposed_option: { ...bundle.option, option_id: "opt_bad_tmpl", option_type: "template_compiled", template_id: "tmpl_1" },
      proposed_model: { ...bundle.model, model_id: "model_bad_tmpl", option_id: "opt_bad_tmpl" },
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_bad_tmpl_01",
    });
    expect(nonAtomicCand.gate).toBe("blocked");

    // Multi-principal idempotency isolation: alice and bob with the same idempotency_key get distinct candidates
    const aliceBundle = makeSkillBundle({ suffix: "01_alice", piRef: "read-only-note-alice@v1" });
    aliceBundle.subtask.context = { namespace: "stage-a-multi", principal_id: "alice" } as typeof aliceBundle.subtask.context;
    const bobBundle = makeSkillBundle({ suffix: "01_bob", piRef: "read-only-note-bob@v1" });
    bobBundle.subtask.context = { namespace: "stage-a-multi", principal_id: "bob" } as typeof bobBundle.subtask.context;
    const idAlice = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: aliceBundle.subtask.goal },
      proposed_subtask: aliceBundle.subtask,
      proposed_option: aliceBundle.option,
      proposed_model: aliceBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      namespace: "stage-a-multi",
      principal_id: "alice",
      idempotency_key: "shared_idem_multi_principal",
    });
    const idBob = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: bobBundle.subtask.goal },
      proposed_subtask: bobBundle.subtask,
      proposed_option: bobBundle.option,
      proposed_model: bobBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      namespace: "stage-a-multi",
      principal_id: "bob",
      idempotency_key: "shared_idem_multi_principal",
    });
    expect(idAlice.gate).toBe("pass");
    expect(idBob.gate).toBe("pass");
    expect(idBob.candidate_id).not.toBe(idAlice.candidate_id);

    // Approve candidate via real persisted host_event operator evidence, then verify LIFE-02: narrative content_hash cannot serve as package_hash
    const op01 = await issueOperatorApproval({
      evidenceRef: "host_event://stage-a-life/appr-life-01",
      candidateId: identified.candidate_id,
      bundle,
      packageHash: pkg.packageHash,
    });
    const approved = await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: op01.actorRef,
      approval_ref: op01.evidenceRef,
    });
    expect(approved.gate).toBe("pass");

    const contentHashRejected = await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: pkg.contentHash,
      content_hash: pkg.contentHash,
      mandate: makeMandate([bundle.option.option_id]),
    });
    expect(contentHashRejected.gate).toBe("blocked");
    expect(contentHashRejected.reason).toContain("content_hash");

    // Even omitting content_hash param, raw SKILL.md hash still fails package hash verification
    const rawHashRejected = await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: pkg.contentHash,
      mandate: makeMandate([bundle.option.option_id]),
    });
    expect(rawHashRejected.gate).toBe("blocked");
    expect((await client.getOptionById(bundle.option.option_id)).rows).toHaveLength(0);

    // Real verified package_hash succeeds atomically
    const registered = await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([bundle.option.option_id]),
    });
    expect(registered).toMatchObject({
      gate: "pass",
      option_id: bundle.option.option_id,
      model_id: bundle.model.model_id,
      reused: false,
    });
  });

  it("LIFE-03: partial Option/Model registration returns reconcile_required and repairs deterministically without duplicates", async () => {
    const pkg = await loadFixturePackage();
    const bundle = makeSkillBundle({ suffix: "03", piRef: "read-only-note-v2@v1" });

    const identified = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "real",
      idempotency_key: "idem_life_03",
    });
    expect(identified.gate).toBe("pass");
    const op03 = await issueOperatorApproval({
      evidenceRef: "host_event://stage-a-life/appr-life-03",
      candidateId: identified.candidate_id,
      bundle,
      packageHash: pkg.packageHash,
    });
    expect((await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: op03.actorRef,
      approval_ref: op03.evidenceRef,
    })).gate).toBe("pass");

    // Simulate a crash leaving ONLY the subtask + option row (no model, candidate still approved)
    await registerSubtask(bundle.subtask);
    await client.putOption(bundle.option);

    const partial = await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([bundle.option.option_id]),
    });
    expect(partial.gate).toBe("reconcile_required");
    expect((await client.getModelById(bundle.model.model_id)).rows).toHaveLength(0);

    // Deterministic reconciliation completes the missing model & candidate status without duplicating option
    const repaired = await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([bundle.option.option_id]),
      reconcile: true,
    });
    expect(repaired).toMatchObject({
      gate: "pass",
      option_id: bundle.option.option_id,
      model_id: bundle.model.model_id,
      reconciled: true,
    });
    expect((await client.getOptionById(bundle.option.option_id)).rows).toHaveLength(1);
    expect((await client.getModelById(bundle.model.model_id)).rows).toHaveLength(1);

    // Immutability: reconcile=true cannot overwrite an already registered candidate's package_hash
    const mutatedFiles = [{ relativePath: "SKILL.md", content: "# Mutated skill body\n" }];
    const mutatedHash = computeSkillPackageHash(mutatedFiles);
    const tamperReconcile = await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: mutatedHash,
      package_files: mutatedFiles,
      mandate: makeMandate([bundle.option.option_id]),
      reconcile: true,
    });
    expect(tamperReconcile.gate).toBe("blocked");
    expect(tamperReconcile.reason).toContain("immutable");
  });

  it("LIFE-04, LIFE-05, LIFE-06 & LIFE-07: governed execution, settle/active_release/revoke live S2 projection, built-in exclusion, and S3 trichotomy", async () => {
    const pkg = await loadFixturePackage();
    const bundle = makeSkillBundle({ suffix: "04", piRef: "read-only-note-04@v1" });
    const identified = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_life_04",
    });
    expect(identified.gate).toBe("pass");
    const op04 = await issueOperatorApproval({
      evidenceRef: "host_event://stage-a-life/appr-life-04",
      candidateId: identified.candidate_id,
      bundle,
      packageHash: pkg.packageHash,
    });
    expect((await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: op04.actorRef,
      approval_ref: op04.evidenceRef,
    })).gate).toBe("pass");
    expect((await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([bundle.option.option_id]),
    })).gate).toBe("pass");

    // Probation option must NOT appear in active capability metadata yet
    expect((await listActiveCapabilityMetadata()).some((c) => c.option_id === bundle.option.option_id)).toBe(false);

    const subtaskEventId = "se_life_04";
    const planRunId = "pr_life_04";
    expect((await beginSubtaskExecution({
      subtask_event_id: subtaskEventId,
      subtask_id: bundle.subtask.subtask_id,
      baseline_id: "life-04-baseline",
      mandate_json: makeMandate([bundle.option.option_id]),
    })).gate).toBe("pass");
    expect((await beginPlanRun({
      plan_run_id: planRunId,
      subtask_event_id: subtaskEventId,
      attempt: 1,
      host_type: "opencode",
      idempotency_key: "idem_pr_life_04",
      mapping_version: "stage-a-v0.5.1",
    })).gate).toBe("pass");

    // LIFE-04: Denial (outside mandate) and cancellation are never recorded as success
    const deniedDecision = await submitPlannerDecision({
      plan_run_id: planRunId,
      planner_id: plannerId,
      idempotency_key: "idem_dec_life_04_denied",
      state_snapshot_ref: "snap_04_denied",
      state_hash: sha256Hex("snap_04_denied"),
      decision: {
        decision: "execute",
        option_id: "opt_not_in_mandate",
        arguments: {},
        rationale: "attempt out-of-mandate execution",
        evidence_refs: ["ev_04"],
        uncertainties: [],
      },
    });
    expect(deniedDecision.gate).toBe("blocked");

    const preAborted = new AbortController();
    preAborted.abort();
    const cancelledExec = await submitPlannerDecision({
      plan_run_id: planRunId,
      planner_id: plannerId,
      idempotency_key: "idem_dec_life_04_cancel",
      state_snapshot_ref: "snap_04_cancel",
      state_hash: sha256Hex("snap_04_cancel"),
      signal: preAborted.signal,
      decision: {
        decision: "execute",
        option_id: bundle.option.option_id,
        arguments: { note_value: "should-cancel" },
        rationale: "cancelled execution test",
        evidence_refs: ["ev_04"],
        uncertainties: [],
      },
    });
    expect(cancelledExec.gate).toBe("blocked");

    // LIFE-04: Real authorized execution records STOMP observations & outcome
    const realExecKey = "idem_dec_life_04_real";
    const knowledgeBefore = (await client.listAllFactRows()).filter((r) => r.layer === "knowledge").length;
    const realDecision = await submitPlannerDecision({
      plan_run_id: planRunId,
      planner_id: plannerId,
      idempotency_key: realExecKey,
      state_snapshot_ref: "snap_04_real",
      state_hash: sha256Hex("snap_04_real"),
      decision: {
        decision: "execute",
        option_id: bundle.option.option_id,
        arguments: { note_value: "value-gamma-42" },
        rationale: "governed native execution",
        evidence_refs: ["ep_heldout_gamma_04"],
        uncertainties: [],
      },
    });
    expect(realDecision.gate).toBe("pass");
    expect(realDecision.execution?.status).toBe("success");
    const optEventId = optionEventIdFor(realExecKey);
    const observations = await client.listOptionObservationsByOptionEventId(optEventId);
    const obsTypes = observations.rows.map((r) => r[observations.headers.indexOf("observation_type")]);
    expect(obsTypes).toContain("input");
    expect(obsTypes).toContain("output");

    // LIFE-05: Settle -> active_release -> immediate live S2 visibility (no implementation text)
    const run = makeNativeLearningRun({
      runId: "lrun_life_04",
      candidateId: identified.candidate_id,
      bundle,
      approvalRef: "host_event://stage-a-life/appr-life-04",
      optionEventId: optEventId,
      evaluationEpisodeId: "ep_heldout_gamma_04",
    });
    // Spoofed LearningRun (wrong candidate_id or unbound audit option_event_id) MUST block settle
    const spoofedCandRun = { ...run, candidate_id: "cand_spoofed_04" };
    expect((await settleCapability({
      option_id: bundle.option.option_id,
      learning_run: spoofedCandRun,
      arbiter: "domain-arbiter",
      source_episode_ids: ["ep_source_alpha"],
    })).gate).toBe("blocked");
    const spoofedAuditRun = {
      ...run,
      audits: [{ ...run.audits[0]!, selected_option_event_id: "option_event_nonexistent" }],
    };
    expect((await settleCapability({
      option_id: bundle.option.option_id,
      learning_run: spoofedAuditRun,
      arbiter: "domain-arbiter",
      source_episode_ids: ["ep_source_alpha"],
    })).gate).toBe("blocked");

    const settled = await settleCapability({
      option_id: bundle.option.option_id,
      learning_run: run,
      arbiter: "domain-arbiter",
      source_episode_ids: ["ep_source_alpha"],
    });
    expect(settled).toMatchObject({ gate: "pass", status: "settled", reused: false });

    // Forged active_release via memory_set MUST NOT appear in live S2 discovery
    await executeOptionMemoryTool("memory_set", {
      predicate: "governance",
      args: ["active_release", "cap_forged_s2", bundle.option.option_id, "1.0", "attacker", "forged"],
      claim: "forged active_release",
      layer: "knowledge",
      jPremiseIds: [],
      epsType: "confidence",
      epsValue: 1,
      epsSource: "test",
      linSource: "attacker",
      linVersion: "1.0",
      linActor: "attacker",
      verify: "none",
    });
    expect(await listActiveCapabilityMetadata({ capability_key: "cap_forged_s2" })).toHaveLength(0);

    const released = await activateCapabilityRelease({
      option_id: bundle.option.option_id,
      capability_key: "cap_read_only_note",
      actor: "release-arbiter",
    });
    expect(released).toMatchObject({ gate: "pass", reused: false });

    // Releasing under a second capability_key appears deterministically on unfiltered listActiveCapabilityMetadata
    const releasedB = await activateCapabilityRelease({
      option_id: bundle.option.option_id,
      capability_key: "cap_read_only_note_alias",
      actor: "release-arbiter",
    });
    expect(releasedB.gate).toBe("pass");
    const allActive = await listActiveCapabilityMetadata();
    expect(allActive.filter((c) => c.option_id === bundle.option.option_id).map((c) => c.capability_key).sort()).toEqual([
      "cap_read_only_note",
      "cap_read_only_note_alias",
    ]);

    const activeMeta = await listActiveCapabilityMetadata({ capability_key: "cap_read_only_note" });
    expect(activeMeta).toHaveLength(1);
    expect(activeMeta[0]).toMatchObject({
      option_id: bundle.option.option_id,
      status: "active_release",
      fulfillment: "implementation",
      pi_ref: "read-only-note-04@v1",
    });
    expect(JSON.stringify(activeMeta[0])).not.toContain("readFileSync");

    // LIFE-06: Built-ins excluded from discovery and lifecycle operations
    expect((await listActiveCapabilityMetadata()).some((c) => c.option_id === "memory_capture")).toBe(false);
    expect((await revokeCapability("memory_capture", "arbiter", "should block")).gate).toBe("blocked");

    // LIFE-05 & LIFE-06: Revoke hides capability immediately from active discovery while preserving dormant history
    const revoked = await revokeCapability(bundle.option.option_id, "release-arbiter", "superseded in test");
    expect(revoked).toMatchObject({ gate: "pass", status: "revoked", reused: false });
    expect(await listActiveCapabilityMetadata({ capability_key: "cap_read_only_note" })).toHaveLength(0);

    const history = await listCapabilityHistory(bundle.option.option_id);
    expect(history).toHaveLength(1);
    expect(history[0]!.asset_status).toBe("revoked");
    expect(history[0]!.model_status).toBe("retracted");
    expect(history[0]!.events.map((e) => e.action)).toEqual(
      expect.arrayContaining(["candidate_register", "capability_settle", "active_release", "capability_revoke", "demotion_index"]),
    );

    // Revoked asset cannot be resurrected via propose_option, re-settled, re-released, or rolled back (even under a new option_id)
    expect((await executeOptionMemoryTool("propose_option", {
      ...bundle.option,
      pi_type: "api",
      pi_ref: "deriveClosure(R2)",
      lin_source: "manual",
      status: "probation",
    })).gate).toBe("blocked");
    expect((await settleCapability({ option_id: bundle.option.option_id, learning_run: run, arbiter: "arbiter" })).gate).toBe("blocked");
    expect((await activateCapabilityRelease({ option_id: bundle.option.option_id, actor: "arbiter" })).gate).toBe("blocked");
    expect((await rollbackCapabilityRelease({
      capability_key: "cap_read_only_note",
      target_prior_option_id: bundle.option.option_id,
      new_option_id: `${bundle.option.option_id}_resurrected`,
      new_model_id: `${bundle.model.model_id}_resurrected`,
      new_version: "2.0",
      actor: "arbiter",
      approval_ref: "appr_rb_resurrect",
      package_ref: SKILL_DIR,
      package_hash: pkg.packageHash,
      mandate: makeMandate([`${bundle.option.option_id}_resurrected`]),
      idempotency_key: "idem_rb_resurrect_revoked",
    })).gate).toBe("blocked");
    expect((await rollbackCapabilityRelease({
      capability_key: "cap_read_only_note",
      target_prior_option_id: bundle.option.option_id,
      new_option_id: bundle.option.option_id,
      new_model_id: bundle.model.model_id,
      new_version: "1.0",
      actor: "arbiter",
      approval_ref: "appr_rb",
      package_ref: SKILL_DIR,
      package_hash: pkg.packageHash,
      mandate: makeMandate([bundle.option.option_id]),
      idempotency_key: "idem_rb_inplace",
    })).gate).toBe("blocked");

    // LIFE-07: S3 narrative-side trichotomy — zero new layer="knowledge" facts created by execution/settle/release/revoke
    // (Note: subtract the 1 explicit negative-test memory_set fact inserted above for cap_forged_s2)
    const knowledgeAfter = (await client.listAllFactRows()).filter((r) => r.layer === "knowledge").length;
    expect(knowledgeAfter).toBe(knowledgeBefore + 1);
  });

  it("LIFE-09..13: prompt-only denial, declarative/mixed isolation, replay idempotency, and read-side candidate exclusion", async () => {
    const pkg = await loadFixturePackage();
    const bundle = makeSkillBundle({ suffix: "09", piRef: "read-only-note-09@v1" });

    // LIFE-10: Declarative-only and null task_signature cannot enter procedural_candidates
    expect((await identifyProceduralCandidate({
      source_kind: "markdown",
      source_ref: "notes/fact.md",
      task_signature: { goal: "declarative only" },
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "real",
      idempotency_key: "idem_life_10_decl",
      declarative_only: true,
    })).gate).toBe("blocked");
    expect((await identifyProceduralCandidate({
      source_kind: "markdown",
      source_ref: "notes/unknown.md",
      task_signature: null,
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "real",
      idempotency_key: "idem_life_10_null_sig",
    })).gate).toBe("blocked");

    const identified = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_life_09",
    });
    expect(identified.gate).toBe("pass");

    // LIFE-09 & LIFE-11: prompt-only approval and dismissal/rejection cannot approve
    expect((await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: "user-prompt",
      approval_ref: "prompt_resp_01",
      prompt_response_only: true,
    })).gate).toBe("blocked");
    expect((await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: "domain-owner",
      approval_ref: "appr_dismissed",
      dismissed: true,
    })).gate).toBe("blocked");

    // LIFE-13: Unapproved candidate never appears in active capability metadata
    expect((await listActiveCapabilityMetadata()).some((c) => c.option_id === bundle.option.option_id)).toBe(false);

    // LIFE-11: Explicit approval replay is idempotent without duplicate governance facts
    const op09 = await issueOperatorApproval({
      evidenceRef: "host_event://stage-a-life/appr-life-09",
      candidateId: identified.candidate_id,
      bundle,
      packageHash: pkg.packageHash,
    });
    const appr1 = await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: op09.actorRef,
      approval_ref: op09.evidenceRef,
    });
    const appr2 = await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: op09.actorRef,
      approval_ref: op09.evidenceRef,
    });
    expect(appr1).toMatchObject({ gate: "pass", reused: false });
    expect(appr2).toMatchObject({ gate: "pass", reused: true, approval_event_id: appr1.approval_event_id });

    // LIFE-12: Partial mixed-candidate admission returns reconcile_required if declarative companion missing
    const partialMixed = await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([bundle.option.option_id]),
      mixed_declarative_fact_id: "fact_missing_mixed_companion",
    });
    expect(partialMixed.gate).toBe("reconcile_required");

    // Once declarative companion is admitted via S6/nu-gate (memory_set), mixed procedural registration succeeds
    const declAdmitted = await memory_set({
      predicate: "note_policy",
      args: ["life12", "read_only"],
      claim: "note_policy(life12, read_only)",
      layer: "knowledge",
      jPremiseIds: [],
      epsType: "confidence",
      epsValue: 0.9,
      epsSource: "verified-fixture",
      linSource: "stage-a-mixed-fixture",
      linVersion: "1.0",
      linActor: "vitest",
      verify: "nu-gate",
    });
    expect(declAdmitted.gate).toBe("pass");
    const regMixed = await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([bundle.option.option_id]),
      mixed_declarative_fact_id: declAdmitted.id,
    });
    expect(regMixed.gate).toBe("pass");
  });

  it("LIFE-14 & LIFE-15: concrete implementation lineage reuse prevents blind duplicates; sidecar/rejected evidence cannot settle", async () => {
    const pkg = await loadFixturePackage();
    const baseBundle = makeSkillBundle({ suffix: "14a", piRef: "read-only-note-14@v1" });
    const idA = await identifyProceduralCandidate({
      source_kind: "trajectory",
      source_ref: "ep_concrete_alpha",
      task_signature: { goal: baseBundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: baseBundle.subtask,
      proposed_option: baseBundle.option,
      proposed_model: baseBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_life_14a",
    });
    expect(idA.gate).toBe("pass");
    const op14a = await issueOperatorApproval({
      evidenceRef: "host_event://stage-a-life/appr-14a",
      candidateId: idA.candidate_id,
      bundle: baseBundle,
      packageHash: pkg.packageHash,
    });
    expect((await approveProceduralCandidate({
      candidate_id: idA.candidate_id,
      actor: op14a.actorRef,
      approval_ref: op14a.evidenceRef,
    })).gate).toBe("pass");
    expect((await registerApprovedCandidate({
      candidate_id: idA.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([baseBundle.option.option_id]),
    })).gate).toBe("pass");

    // LIFE-14: Blind duplicate Option for same (pi_type, pi_ref) — even under a DIFFERENT subtask — without parent lineage is blocked
    const dupBundle = makeSkillBundle({
      suffix: "14b",
      piRef: "read-only-note-14@v1",
      subtaskId: "subtask_different_14b",
    });
    const idDup = await identifyProceduralCandidate({
      source_kind: "trajectory",
      source_ref: "ep_concrete_beta",
      task_signature: { goal: dupBundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: dupBundle.subtask,
      proposed_option: dupBundle.option,
      proposed_model: dupBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_life_14b_dup",
    });
    const op14b = await issueOperatorApproval({
      evidenceRef: "host_event://stage-a-life/appr-14b-dup",
      candidateId: idDup.candidate_id,
      bundle: dupBundle,
      packageHash: pkg.packageHash,
    });
    expect((await approveProceduralCandidate({
      candidate_id: idDup.candidate_id,
      actor: op14b.actorRef,
      approval_ref: op14b.evidenceRef,
    })).gate).toBe("pass");
    const dupReg = await registerApprovedCandidate({
      candidate_id: idDup.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([dupBundle.option.option_id]),
    });
    expect(dupReg.gate).toBe("blocked");
    expect(dupReg.reason).toContain("parent_option_id");

    // Lineage-preserving v2 (parent=v1) AND v3 (parent=v2) both succeed without duplicate-detection false positives
    const versionedBundle = makeSkillBundle({
      suffix: "14c",
      piRef: "read-only-note-14@v1",
      version: "2.0",
      subtaskId: baseBundle.subtask.subtask_id,
      parentOptionId: baseBundle.option.option_id,
      parentVersion: "1.0",
      originEventId: "opt_evt_lineage_14",
    });
    const idVer = await identifyProceduralCandidate({
      source_kind: "trajectory",
      source_ref: "ep_concrete_beta_v2",
      task_signature: { goal: versionedBundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: versionedBundle.subtask,
      proposed_option: versionedBundle.option,
      proposed_model: versionedBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_life_14c_ver",
    });
    const op14c = await issueOperatorApproval({
      evidenceRef: "host_event://stage-a-life/appr-14c-ver",
      candidateId: idVer.candidate_id,
      bundle: versionedBundle,
      packageHash: pkg.packageHash,
    });
    expect((await approveProceduralCandidate({
      candidate_id: idVer.candidate_id,
      actor: op14c.actorRef,
      approval_ref: op14c.evidenceRef,
    })).gate).toBe("pass");
    const verReg = await registerApprovedCandidate({
      candidate_id: idVer.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([versionedBundle.option.option_id]),
    });
    expect(verReg.gate).toBe("pass");

    const v3Bundle = makeSkillBundle({
      suffix: "14d",
      piRef: "read-only-note-14@v1",
      version: "3.0",
      subtaskId: baseBundle.subtask.subtask_id,
      parentOptionId: versionedBundle.option.option_id,
      parentVersion: "2.0",
      originEventId: "opt_evt_lineage_14_v3",
    });
    const idV3 = await identifyProceduralCandidate({
      source_kind: "trajectory",
      source_ref: "ep_concrete_gamma_v3",
      task_signature: { goal: v3Bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: v3Bundle.subtask,
      proposed_option: v3Bundle.option,
      proposed_model: v3Bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_life_14d_v3",
    });
    const op14d = await issueOperatorApproval({
      evidenceRef: "host_event://stage-a-life/appr-14d-v3",
      candidateId: idV3.candidate_id,
      bundle: v3Bundle,
      packageHash: pkg.packageHash,
    });
    expect((await approveProceduralCandidate({
      candidate_id: idV3.candidate_id,
      actor: op14d.actorRef,
      approval_ref: op14d.evidenceRef,
    })).gate).toBe("pass");
    expect((await registerApprovedCandidate({
      candidate_id: idV3.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([v3Bundle.option.option_id]),
    })).gate).toBe("pass");

    // LIFE-15: Sidecar-only LearningRun and rejected/failed verification cannot settle
    const sidecarRun = makeNativeLearningRun({
      runId: "lrun_sidecar_15",
      candidateId: idA.candidate_id,
      bundle: baseBundle,
      approvalRef: op14a.evidenceRef,
      optionEventId: "opt_evt_fake_sidecar",
      evaluationEpisodeId: "ep_heldout_15",
      evaluationMode: "sidecar",
    });
    const sidecarSettle = await settleCapability({
      option_id: baseBundle.option.option_id,
      learning_run: sidecarRun,
      arbiter: "arbiter",
    });
    expect(sidecarSettle.gate).toBe("blocked");
    expect(sidecarSettle.reason).toContain("invalid LearningRun");

    const failedRun = makeNativeLearningRun({
      runId: "lrun_failed_15",
      candidateId: idA.candidate_id,
      bundle: baseBundle,
      approvalRef: op14a.evidenceRef,
      optionEventId: "opt_evt_fake_fail",
      evaluationEpisodeId: "ep_heldout_15b",
      evaluationMode: "real",
      outcomeStatus: "failure",
    });
    const failedSettle = await settleCapability({
      option_id: baseBundle.option.option_id,
      learning_run: failedRun,
      arbiter: "arbiter",
    });
    expect(failedSettle.gate).toBe("blocked");
    expect(failedSettle.reason).toContain("invalid LearningRun");

    // Idempotent replay of already-registered v2 MUST still succeed even after superseded parent v1 is revoked
    expect((await revokeCapability(baseBundle.option.option_id, "arbiter", "superseded by v2")).gate).toBe("pass");
    expect(await registerApprovedCandidate({
      candidate_id: idVer.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([versionedBundle.option.option_id]),
    })).toMatchObject({ gate: "pass", reused: true, option_id: versionedBundle.option.option_id });
  });

  it("LIFE-08: isolated RocksDB restart and replay create zero duplicate Option, Model, event, or active_release rows", async () => {
    const pkg = await loadFixturePackage();
    await mkdir(resolve(".data"), { recursive: true });
    const rocksDir = await mkdtemp(resolve(".data/stage-a-life08-"));
    let server: { endpoint: string; stop: () => Promise<void> } | undefined;

    try {
      server = await startRocksServer(rocksDir, true);
      const rocksClient = new MnesticClient({ endpoint: server.endpoint });
      setMemoryClient(rocksClient);

      await registerPlanner({
        planner_id: "life08_planner",
        claim: "RocksDB recovery planner",
        layer: "planner",
        j_premise_ids: [],
        instructions_ref: "stage-a/life08/v1",
        instructions_version: "1.0",
        inference_ref: "test",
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

      const bundle = makeSkillBundle({ suffix: "08_rocks", piRef: "read-only-note@v1" });
      const id1 = await identifyProceduralCandidate({
        source_kind: "skill",
        source_ref: `${SKILL_DIR}/SKILL.md`,
        task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
        proposed_subtask: bundle.subtask,
        proposed_option: bundle.option,
        proposed_model: bundle.model,
        package_ref: SKILL_DIR,
        evidence_mode: "real",
        idempotency_key: "idem_life_08",
      });
      expect(id1.gate).toBe("pass");
      const op08 = await issueOperatorApproval({
        evidenceRef: "host_event://stage-a-life/appr-08",
        candidateId: id1.candidate_id,
        bundle,
        packageHash: pkg.packageHash,
      });
      expect((await approveProceduralCandidate({
        candidate_id: id1.candidate_id,
        actor: op08.actorRef,
        approval_ref: op08.evidenceRef,
      })).gate).toBe("pass");
      expect((await registerApprovedCandidate({
        candidate_id: id1.candidate_id,
        package_hash: pkg.packageHash,
        mandate: makeMandate([bundle.option.option_id]),
      })).gate).toBe("pass");

      await beginSubtaskExecution({
        subtask_event_id: "se_08",
        subtask_id: bundle.subtask.subtask_id,
        baseline_id: "life08",
        mandate_json: makeMandate([bundle.option.option_id]),
      });
      await beginPlanRun({
        plan_run_id: "pr_08",
        subtask_event_id: "se_08",
        attempt: 1,
        host_type: "opencode",
        idempotency_key: "idem_pr_08",
        mapping_version: "stage-a-v0.5.1",
      });
      const execKey = "idem_exec_08";
      const execRes = await submitPlannerDecision({
        plan_run_id: "pr_08",
        planner_id: "life08_planner",
        idempotency_key: execKey,
        state_snapshot_ref: "snap_08",
        state_hash: sha256Hex("snap_08"),
        decision: {
          decision: "execute",
          option_id: bundle.option.option_id,
          arguments: { note_value: "rocks-persisted-val" },
          rationale: "native rocks execution",
          evidence_refs: ["ep_heldout_08"],
          uncertainties: [],
        },
      });
      expect(execRes.gate).toBe("pass");
      const run08 = makeNativeLearningRun({
        runId: "lrun_08",
        candidateId: id1.candidate_id,
        bundle,
        approvalRef: op08.evidenceRef,
        optionEventId: optionEventIdFor(execKey),
        evaluationEpisodeId: "ep_heldout_08",
      });
      expect((await settleCapability({ option_id: bundle.option.option_id, learning_run: run08, arbiter: "arbiter" })).gate).toBe("pass");
      expect((await activateCapabilityRelease({ option_id: bundle.option.option_id, capability_key: "cap_life08", actor: "arbiter" })).gate).toBe("pass");

      // Restart RocksDB on the same data directory and replay every step
      await server.stop();
      server = await startRocksServer(rocksDir, false);
      const restartedClient = new MnesticClient({ endpoint: server.endpoint });
      setMemoryClient(restartedClient);

      expect(await identifyProceduralCandidate({
        source_kind: "skill",
        source_ref: `${SKILL_DIR}/SKILL.md`,
        task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
        proposed_subtask: bundle.subtask,
        proposed_option: bundle.option,
        proposed_model: bundle.model,
        package_ref: SKILL_DIR,
        evidence_mode: "real",
        idempotency_key: "idem_life_08",
      })).toMatchObject({ gate: "pass", candidate_id: id1.candidate_id, reused: true });
      expect(await approveProceduralCandidate({
        candidate_id: id1.candidate_id,
        actor: op08.actorRef,
        approval_ref: op08.evidenceRef,
      })).toMatchObject({ gate: "pass", reused: true });
      expect(await registerApprovedCandidate({
        candidate_id: id1.candidate_id,
        package_hash: pkg.packageHash,
        mandate: makeMandate([bundle.option.option_id]),
      })).toMatchObject({ gate: "pass", reused: true });
      expect(await settleCapability({
        option_id: bundle.option.option_id,
        learning_run: run08,
        arbiter: "arbiter",
      })).toMatchObject({ gate: "pass", reused: true });
      expect(await activateCapabilityRelease({
        option_id: bundle.option.option_id,
        capability_key: "cap_life08",
        actor: "arbiter",
      })).toMatchObject({ gate: "pass", reused: true });

      expect(await restartedClient.listOptions()).toHaveLength(1);
      expect(await restartedClient.listModels()).toHaveLength(1);
      expect(await listActiveCapabilityMetadata({ capability_key: "cap_life08" })).toHaveLength(1);

      // Point 3 / DEL-04: Cross-run duplicate verdict_key MUST remain blocked AFTER RocksDB restart
      // even when the caller omits existing_conclusive_verdict_keys.
      const postRestartExecKey = "idem_exec_life_08_post_restart_dup";
      expect((await submitPlannerDecision({
        plan_run_id: "pr_08",
        planner_id: "life08_planner",
        idempotency_key: postRestartExecKey,
        state_snapshot_ref: "snap_08_post_restart_dup",
        state_hash: sha256Hex("snap_08_post_restart_dup"),
        decision: {
          decision: "execute",
          option_id: bundle.option.option_id,
          arguments: { note_value: "dup-after-restart" },
          rationale: "attempt cross-run duplicate verdict after RocksDB restart",
          evidence_refs: ["ep_heldout_08"],
          uncertainties: [],
        },
      })).gate).toBe("pass");
      const postRestartDupRun = makeNativeLearningRun({
        runId: "lrun_08_post_restart_dup",
        candidateId: id1.candidate_id,
        bundle,
        approvalRef: op08.evidenceRef,
        optionEventId: optionEventIdFor(postRestartExecKey),
        evaluationEpisodeId: "ep_heldout_08",
      });
      const postRestartDupRes = await settleCapability({
        option_id: bundle.option.option_id,
        learning_run: postRestartDupRun,
        arbiter: "operator://stage-a-life/arbiter",
      });
      expect(postRestartDupRes.gate).toBe("blocked");
      expect(postRestartDupRes.reason).toContain("duplicate conclusive verdict");
    } finally {
      setMemoryClient(client);
      if (server) await server.stop();
      await rm(rocksDir, { recursive: true, force: true });
    }
  }, 45_000);

  it("DEL-02, DEL-03, DEL-04, DEL-05 & DEL-06: delegated operator/policy_auto approval, escalation, settlement uniqueness, material-change invalidation, and safety demotion", async () => {
    const pkg = await loadFixturePackage();
    const nowSec = Math.floor(Date.now() / 1000);
    const trustedImplRef = "read-only-note-del-trusted@v1";
    registerControlledOptionImplementation("skill", trustedImplRef, async (args) => ({
      output: { key: "declared", value: String(args.note_value), read_only: true },
      evaluation: { scalar_reward: null },
    }));

    // Seed a trusted settled implementation (v1) via operator approval first
    const baseBundle = makeSkillBundle({ suffix: "del_base", piRef: trustedImplRef, version: "1.0" });
    const idBase = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: baseBundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: baseBundle.subtask,
      proposed_option: baseBundle.option,
      proposed_model: baseBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_del_base_v1",
    });
    expect(idBase.gate).toBe("pass");
    const opBase = await issueOperatorApproval({
      evidenceRef: "host_event://stage-a-life/del-base-op",
      candidateId: idBase.candidate_id,
      bundle: baseBundle,
      packageHash: pkg.packageHash,
    });
    expect((await approveProceduralCandidate({
      candidate_id: idBase.candidate_id,
      actor: opBase.actorRef,
      approval_ref: opBase.evidenceRef,
    })).gate).toBe("pass");
    expect((await registerApprovedCandidate({
      candidate_id: idBase.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([baseBundle.option.option_id]),
    })).gate).toBe("pass");
    await beginSubtaskExecution({
      subtask_event_id: "se_del_base",
      subtask_id: baseBundle.subtask.subtask_id,
      baseline_id: "del-base",
      mandate_json: makeMandate([baseBundle.option.option_id]),
    });
    await beginPlanRun({
      plan_run_id: "pr_del_base",
      subtask_event_id: "se_del_base",
      attempt: 1,
      host_type: "opencode",
      idempotency_key: "idem_pr_del_base",
      mapping_version: "stage-a-v0.6.0",
    });
    const baseExecKey = "idem_exec_del_base";
    expect((await submitPlannerDecision({
      plan_run_id: "pr_del_base",
      planner_id: plannerId,
      idempotency_key: baseExecKey,
      state_snapshot_ref: "snap_del_base",
      state_hash: sha256Hex("snap_del_base"),
      decision: {
        decision: "execute",
        option_id: baseBundle.option.option_id,
        arguments: { note_value: "base-ok" },
        rationale: "native base eval",
        evidence_refs: ["ep_del_base_gamma"],
        uncertainties: [],
      },
    })).gate).toBe("pass");
    const baseRun = makeNativeLearningRun({
      runId: "lrun_del_base",
      candidateId: idBase.candidate_id,
      bundle: baseBundle,
      approvalRef: opBase.evidenceRef,
      optionEventId: optionEventIdFor(baseExecKey),
      evaluationEpisodeId: "ep_del_base_gamma",
    });
    expect((await settleCapability({
      option_id: baseBundle.option.option_id,
      learning_run: baseRun,
      arbiter: "operator://stage-a-life/owner",
    })).gate).toBe("pass");

    // Standing mandate for low-risk reuse of trustedImplRef (approval_registration + settlement_release)
    const standingPolicy: StandingMandatePolicy = {
      policy_id: "standing_read_note_reuse",
      policy_version: "1.0.0",
      issuer_ref: "operator://stage-a-life/owner",
      namespace: "stage-a-life",
      principal_id: null,
      task_family: baseBundle.subtask.goal,
      procedure_family: "read-only-note-del-trusted",
      allowed_effects: ["read"],
      budget: { unit: "steps", limit: 20 },
      permitted_transitions: ["approval_registration", "settlement_release"],
      expires_at: nowSec + 3600,
      revoked_at: null,
    };
    expect((await recordStandingMandatePolicy({ policy: standingPolicy })).gate).toBe("pass");

    // DEL-02: policy_auto approves & registers a lineage-preserving version reusing the trusted implementation
    const autoBundle = makeSkillBundle({
      suffix: "del_auto_v2",
      piRef: trustedImplRef,
      version: "2.0",
      subtaskId: baseBundle.subtask.subtask_id,
      parentOptionId: baseBundle.option.option_id,
      parentVersion: "1.0",
      originEventId: optionEventIdFor(baseExecKey),
    });
    const idAuto = await identifyProceduralCandidate({
      source_kind: "trajectory",
      source_ref: "ep_del_auto_src",
      task_signature: { goal: autoBundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: autoBundle.subtask,
      proposed_option: autoBundle.option,
      proposed_model: autoBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_del_auto_v2",
    });
    expect(idAuto.gate).toBe("pass");
    const autoApprRef = "host_event://stage-a-life/del-auto-v2-appr";
    const autoEvidence: ApprovalEvidence = {
      approval_kind: "policy_auto",
      evidence_ref: autoApprRef,
      actor_ref: "host://stage-a-life/policy-engine",
      transition: "approval_registration",
      candidate_id: idAuto.candidate_id,
      candidate_version: "2.0",
      package_hash: pkg.packageHash,
      namespace: "stage-a-life",
      principal_id: null,
      task_family: autoBundle.subtask.goal,
      procedure_family: "read-only-note-del-trusted",
      effects: ["read"],
      budget: { unit: "steps", limit: 20 },
      policy_id: standingPolicy.policy_id,
      policy_version: standingPolicy.policy_version,
    };
    expect((await recordHostApprovalEvidence({ evidence: autoEvidence })).gate).toBe("pass");
    const autoApproved = await approveProceduralCandidate({
      candidate_id: idAuto.candidate_id,
      actor: "host://stage-a-life/policy-engine",
      approval_ref: autoApprRef,
    });
    expect(autoApproved).toMatchObject({
      gate: "pass",
      approval_kind: "policy_auto",
      policy_id: standingPolicy.policy_id,
      policy_version: standingPolicy.policy_version,
    });
    // Replay returns reused with no duplicate approval
    expect(await approveProceduralCandidate({
      candidate_id: idAuto.candidate_id,
      actor: "host://stage-a-life/policy-engine",
      approval_ref: autoApprRef,
    })).toMatchObject({ gate: "pass", reused: true, approval_event_id: autoApproved.approval_event_id });

    // Registration succeeds and records policy_auto metadata
    const autoReg = await registerApprovedCandidate({
      candidate_id: idAuto.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([autoBundle.option.option_id]),
    });
    expect(autoReg).toMatchObject({ gate: "pass", approval_kind: "policy_auto" });

    // DEL-03: New executable code blocks policy_auto and requires operator escalation
    const newCodeRef = "read-only-note-brand-new@v1";
    const newCodePolicy: StandingMandatePolicy = {
      ...standingPolicy,
      policy_id: "standing_new_code_attempt",
      procedure_family: "read-only-note-brand-new",
    };
    expect((await recordStandingMandatePolicy({ policy: newCodePolicy })).gate).toBe("pass");
    const newCodeBundle = makeSkillBundle({ suffix: "del_new_code", piRef: newCodeRef, version: "1.0" });
    const idNewCode = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: newCodeBundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: newCodeBundle.subtask,
      proposed_option: newCodeBundle.option,
      proposed_model: newCodeBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_del_new_code",
    });
    const newCodeApprRef = "host_event://stage-a-life/del-new-code-auto";
    await recordHostApprovalEvidence({
      evidence: {
        ...autoEvidence,
        evidence_ref: newCodeApprRef,
        candidate_id: idNewCode.candidate_id,
        candidate_version: "1.0",
        procedure_family: "read-only-note-brand-new",
        policy_id: newCodePolicy.policy_id,
      },
    });
    const newCodeRes = await approveProceduralCandidate({
      candidate_id: idNewCode.candidate_id,
      actor: "host://stage-a-life/policy-engine",
      approval_ref: newCodeApprRef,
    });
    expect(newCodeRes.gate).toBe("blocked");
    expect(newCodeRes.reason).toContain("new_executable_code");

    // DEL-03: Replaying autoApprRef for another candidate blocks
    expect((await approveProceduralCandidate({
      candidate_id: idNewCode.candidate_id,
      actor: "host://stage-a-life/policy-engine",
      approval_ref: autoApprRef,
    })).gate).toBe("blocked");

    // DEL-04: Automatic settlement under standing mandate works, and cross-run duplicate verdict_key blocks
    await beginSubtaskExecution({
      subtask_event_id: "se_del_auto_v2",
      subtask_id: autoBundle.subtask.subtask_id,
      baseline_id: "del-auto-v2",
      mandate_json: makeMandate([autoBundle.option.option_id]),
    });
    await beginPlanRun({
      plan_run_id: "pr_del_auto_v2",
      subtask_event_id: "se_del_auto_v2",
      attempt: 1,
      host_type: "opencode",
      idempotency_key: "idem_pr_del_auto_v2",
      mapping_version: "stage-a-v0.6.0",
    });
    const autoExecKey = "idem_exec_del_auto_v2";
    expect((await submitPlannerDecision({
      plan_run_id: "pr_del_auto_v2",
      planner_id: plannerId,
      idempotency_key: autoExecKey,
      state_snapshot_ref: "snap_del_auto_v2",
      state_hash: sha256Hex("snap_del_auto_v2"),
      decision: {
        decision: "execute",
        option_id: autoBundle.option.option_id,
        arguments: { note_value: "auto-eval-ok" },
        rationale: "native auto eval",
        evidence_refs: ["ep_del_auto_gamma"],
        uncertainties: [],
      },
    })).gate).toBe("pass");
    const autoSettleApprRef = "host_event://stage-a-life/del-auto-v2-settle";
    await recordHostApprovalEvidence({
      evidence: {
        ...autoEvidence,
        evidence_ref: autoSettleApprRef,
        transition: "settlement_release",
      },
    });
    const autoRun = {
      ...makeNativeLearningRun({
        runId: "lrun_del_auto_v2",
        candidateId: idAuto.candidate_id,
        bundle: autoBundle,
        approvalRef: autoApprRef,
        optionEventId: optionEventIdFor(autoExecKey),
        evaluationEpisodeId: "ep_del_auto_gamma",
      }),
      learning_evidence_refs: ["ep_del_auto_src"],
    };
    const autoSettled = await settleCapability({
      option_id: autoBundle.option.option_id,
      learning_run: autoRun,
      arbiter: "host://stage-a-life/policy-engine",
      approval_ref: autoSettleApprRef,
    });
    expect(autoSettled).toMatchObject({ gate: "pass", status: "settled", reused: false });

    // Cross-run duplicate verdict_key on same candidate/version/episode MUST block even without caller existing_conclusive_verdict_keys
    const dupExecKey = "idem_exec_del_auto_v2_dup";
    expect((await submitPlannerDecision({
      plan_run_id: "pr_del_auto_v2",
      planner_id: plannerId,
      idempotency_key: dupExecKey,
      state_snapshot_ref: "snap_del_auto_v2_dup",
      state_hash: sha256Hex("snap_del_auto_v2_dup"),
      decision: {
        decision: "execute",
        option_id: autoBundle.option.option_id,
        arguments: { note_value: "auto-eval-dup" },
        rationale: "attempt duplicate episode verdict",
        evidence_refs: ["ep_del_auto_gamma"],
        uncertainties: [],
      },
    })).gate).toBe("pass");
    const dupVerdictRun = {
      ...makeNativeLearningRun({
        runId: "lrun_del_auto_v2_different_run_id",
        candidateId: idAuto.candidate_id,
        bundle: autoBundle,
        approvalRef: autoApprRef,
        optionEventId: optionEventIdFor(dupExecKey),
        evaluationEpisodeId: "ep_del_auto_gamma",
      }),
      learning_evidence_refs: ["ep_del_auto_src"],
    };
    const dupVerdictRes = await settleCapability({
      option_id: autoBundle.option.option_id,
      learning_run: dupVerdictRun,
      arbiter: "host://stage-a-life/policy-engine",
      approval_ref: autoSettleApprRef,
    });
    expect(dupVerdictRes.gate).toBe("blocked");
    expect(dupVerdictRes.reason).toContain("duplicate conclusive verdict");

    // DEL-05: Material change invalidates policy_auto approval
    const mutatedFiles = [{ relativePath: "SKILL.md", content: "# Changed\n" }];
    const mutatedHash = computeSkillPackageHash(mutatedFiles);
    const matBundle = makeSkillBundle({
      suffix: "del_mat_v3",
      piRef: trustedImplRef,
      version: "3.0",
      subtaskId: baseBundle.subtask.subtask_id,
      parentOptionId: autoBundle.option.option_id,
      parentVersion: "2.0",
      originEventId: optionEventIdFor(autoExecKey),
    });
    const idMat = await identifyProceduralCandidate({
      source_kind: "trajectory",
      source_ref: "ep_del_mat_src",
      task_signature: { goal: matBundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: matBundle.subtask,
      proposed_option: matBundle.option,
      proposed_model: matBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_del_mat_v3",
    });
    const matApprRef = "host_event://stage-a-life/del-mat-v3-auto";
    await recordHostApprovalEvidence({
      evidence: {
        ...autoEvidence,
        evidence_ref: matApprRef,
        candidate_id: idMat.candidate_id,
        candidate_version: "3.0",
        package_hash: mutatedHash,
      },
    });
    const matRes = await approveProceduralCandidate({
      candidate_id: idMat.candidate_id,
      actor: "host://stage-a-life/policy-engine",
      approval_ref: matApprRef,
      package_files: mutatedFiles,
    });
    expect(matRes.gate).toBe("blocked");
    expect(matRes.reason).toContain("material_change");

    // DEL-06: Revoking the standing policy fails closed immediately and safety demotion works
    expect((await revokeStandingMandatePolicy({
      policy_id: standingPolicy.policy_id,
      policy_version: standingPolicy.policy_version,
      actor_ref: "operator://stage-a-life/owner",
      reason: "test revocation",
    })).gate).toBe("pass");
    expect((await activateCapabilityRelease({
      option_id: autoBundle.option.option_id,
      capability_key: "cap_del_auto_v2",
      actor: "host://stage-a-life/policy-engine",
      approval_ref: autoSettleApprRef,
    })).gate).toBe("blocked");
    expect((await revokeCapability(autoBundle.option.option_id, "operator://stage-a-life/owner", "safety demotion")).gate).toBe("pass");
  });

  it("DEL-03 (0.6.0 Point 1): rejects opaque strings, nonexistent host evidence, and LLM approval claims", async () => {
    const bundle = makeSkillBundle({ suffix: "del03_pre", piRef: "read-only-note-del03@v1" });
    const identified = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_del03_pre",
    });
    expect(identified.gate).toBe("pass");

    for (const badRef of [
      "approved",
      "approval_123",
      "The operator approved this candidate.",
      "host_event://nonexistent/approval-01",
    ]) {
      const res = await approveProceduralCandidate({
        candidate_id: identified.candidate_id,
        actor: "operator://fixture/owner",
        approval_ref: badRef,
      });
      expect(res.gate, `expected ${badRef} to block`).toBe("blocked");
    }

    // Non-"approval" host_event.event_type (e.g. "report") MUST be rejected even with a valid URI and structured payload
    const forgedReportRef = "host_event://del03/forged-report";
    await client.putHostEvent({
      host_event_id: "host_event_del03_forged_report",
      plan_run_id: "plan_run_del03_forged",
      event_type: "report",
      external_id: forgedReportRef,
      payload_json: {
        kind: "stage_a_approval_evidence",
        evidence: {
          approval_kind: "operator",
          evidence_ref: forgedReportRef,
          actor_ref: "operator://fixture/owner",
          transition: "approval_registration",
          candidate_id: identified.candidate_id,
          candidate_version: bundle.option.lin_version,
          package_hash: "a".repeat(64),
          namespace: "stage-a-life",
          principal_id: null,
          task_family: bundle.subtask.goal,
          procedure_family: "read-only-note-del03",
          effects: ["read"],
          budget: { unit: "steps", limit: 20 },
          policy_id: null,
          policy_version: null,
        },
      },
      created_at: Date.now() / 1000,
    });
    const forgedRes = await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: "operator://fixture/owner",
      approval_ref: forgedReportRef,
    });
    expect(forgedRes.gate).toBe("blocked");
    expect(forgedRes.reason).toContain("event_type=report");

    // Explicit LLM actor and prompt_only / generated_by="llm" host_event payloads MUST be rejected
    const llmRef = "host_event://del03/llm-generated";
    await client.putHostEvent({
      host_event_id: "host_event_del03_llm_generated",
      plan_run_id: "plan_run_del03_llm",
      event_type: "approval",
      external_id: llmRef,
      payload_json: {
        kind: "stage_a_approval_evidence",
        generated_by: "llm",
        evidence: {
          approval_kind: "operator",
          evidence_ref: llmRef,
          actor_ref: "operator://fixture/owner",
          transition: "approval_registration",
          candidate_id: identified.candidate_id,
          candidate_version: bundle.option.lin_version,
          package_hash: "a".repeat(64),
          namespace: "stage-a-life",
          principal_id: null,
          task_family: bundle.subtask.goal,
          procedure_family: "read-only-note-del03",
          effects: ["read"],
          budget: { unit: "steps", limit: 20 },
          policy_id: null,
          policy_version: null,
        },
      },
      created_at: Date.now() / 1000,
    });
    expect((await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: "operator://fixture/owner",
      approval_ref: llmRef,
    })).gate).toBe("blocked");

    const llmActorRes = await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: "llm://assistant/self-approve",
      approval_ref: "host_event://del03/nonexistent-llm",
    });
    expect(llmActorRes.gate).toBe("blocked");
  });

  it("DEL-03 (0.6.0 standing policy escalation): blocks expired policy, expanded effects/budget, missing personal consent, and unresolved conflict", async () => {
    const pkg = await loadFixturePackage();
    const nowSec = Math.floor(Date.now() / 1000);
    const trustedRef = "read-only-note-del03-esc@v1";
    registerControlledOptionImplementation("skill", trustedRef, async (args) => ({
      output: { key: "declared", value: String(args.note_value), read_only: true },
      evaluation: { scalar_reward: null },
    }));

    // Seed a trusted settled v1 implementation so new_executable_code does not mask the policy checks
    const seedBundle = makeSkillBundle({ suffix: "del03_esc_seed", piRef: trustedRef, version: "1.0" });
    const idSeed = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: seedBundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: seedBundle.subtask,
      proposed_option: seedBundle.option,
      proposed_model: seedBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_del03_esc_seed",
    });
    expect(idSeed.gate).toBe("pass");
    const opSeed = await issueOperatorApproval({
      evidenceRef: "host_event://stage-a-life/del03-esc-seed-op",
      candidateId: idSeed.candidate_id,
      bundle: seedBundle,
      packageHash: pkg.packageHash,
    });
    expect((await approveProceduralCandidate({
      candidate_id: idSeed.candidate_id,
      actor: opSeed.actorRef,
      approval_ref: opSeed.evidenceRef,
    })).gate).toBe("pass");
    expect((await registerApprovedCandidate({
      candidate_id: idSeed.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([seedBundle.option.option_id]),
    })).gate).toBe("pass");
    await beginSubtaskExecution({
      subtask_event_id: "se_del03_esc_seed",
      subtask_id: seedBundle.subtask.subtask_id,
      baseline_id: "del03-esc-seed",
      mandate_json: makeMandate([seedBundle.option.option_id]),
    });
    await beginPlanRun({
      plan_run_id: "pr_del03_esc_seed",
      subtask_event_id: "se_del03_esc_seed",
      attempt: 1,
      host_type: "opencode",
      idempotency_key: "idem_pr_del03_esc_seed",
      mapping_version: "stage-a-v0.6.0",
    });
    const seedExecKey = "idem_exec_del03_esc_seed";
    expect((await submitPlannerDecision({
      plan_run_id: "pr_del03_esc_seed",
      planner_id: plannerId,
      idempotency_key: seedExecKey,
      state_snapshot_ref: "snap_del03_esc_seed",
      state_hash: sha256Hex("snap_del03_esc_seed"),
      decision: {
        decision: "execute",
        option_id: seedBundle.option.option_id,
        arguments: { note_value: "esc-seed-ok" },
        rationale: "native seed eval for escalation checks",
        evidence_refs: ["ep_del03_esc_seed_gamma"],
        uncertainties: [],
      },
    })).gate).toBe("pass");
    expect((await settleCapability({
      option_id: seedBundle.option.option_id,
      learning_run: makeNativeLearningRun({
        runId: "lrun_del03_esc_seed",
        candidateId: idSeed.candidate_id,
        bundle: seedBundle,
        approvalRef: opSeed.evidenceRef,
        optionEventId: optionEventIdFor(seedExecKey),
        evaluationEpisodeId: "ep_del03_esc_seed_gamma",
      }),
      arbiter: "operator://stage-a-life/owner",
    })).gate).toBe("pass");

    const basePolicy: StandingMandatePolicy = {
      policy_id: "standing_del03_expired",
      policy_version: "1.0.0",
      issuer_ref: "operator://stage-a-life/owner",
      namespace: "stage-a-life",
      principal_id: null,
      task_family: seedBundle.subtask.goal,
      procedure_family: "read-only-note-del03-esc",
      allowed_effects: ["read"],
      budget: { unit: "steps", limit: 20 },
      permitted_transitions: ["approval_registration"],
      expires_at: nowSec - 60,
      revoked_at: null,
    };
    expect((await recordStandingMandatePolicy({ policy: basePolicy })).gate).toBe("pass");

    // 1. Expired standing policy
    const expBundle = makeSkillBundle({
      suffix: "del03_exp",
      piRef: trustedRef,
      version: "2.0",
      subtaskId: seedBundle.subtask.subtask_id,
      parentOptionId: seedBundle.option.option_id,
      parentVersion: "1.0",
      originEventId: optionEventIdFor(seedExecKey),
    });
    const idExp = await identifyProceduralCandidate({
      source_kind: "trajectory",
      source_ref: "ep_del03_exp_src",
      task_signature: { goal: expBundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: expBundle.subtask,
      proposed_option: expBundle.option,
      proposed_model: expBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_del03_exp",
    });
    const expRef = "host_event://stage-a-life/del03-exp-appr";
    await recordHostApprovalEvidence({
      evidence: {
        approval_kind: "policy_auto",
        evidence_ref: expRef,
        actor_ref: "host://stage-a-life/policy-engine",
        transition: "approval_registration",
        candidate_id: idExp.candidate_id,
        candidate_version: "2.0",
        package_hash: pkg.packageHash,
        namespace: "stage-a-life",
        principal_id: null,
        task_family: expBundle.subtask.goal,
        procedure_family: "read-only-note-del03-esc",
        effects: ["read"],
        budget: { unit: "steps", limit: 20 },
        policy_id: basePolicy.policy_id,
        policy_version: basePolicy.policy_version,
      },
    });
    const expRes = await approveProceduralCandidate({
      candidate_id: idExp.candidate_id,
      actor: "host://stage-a-life/policy-engine",
      approval_ref: expRef,
    });
    expect(expRes.gate).toBe("blocked");
    expect(expRes.reason).toContain("policy_expired");

    // 2. Expanded effects & exceeded budget against active standing policy
    const activePolicy: StandingMandatePolicy = {
      ...basePolicy,
      policy_id: "standing_del03_bounded",
      expires_at: nowSec + 3600,
    };
    expect((await recordStandingMandatePolicy({ policy: activePolicy })).gate).toBe("pass");

    const effBundle = makeSkillBundle({
      suffix: "del03_eff",
      piRef: trustedRef,
      version: "2.1",
      subtaskId: seedBundle.subtask.subtask_id,
      parentOptionId: seedBundle.option.option_id,
      parentVersion: "1.0",
      originEventId: optionEventIdFor(seedExecKey),
    });
    const idEff = await identifyProceduralCandidate({
      source_kind: "trajectory",
      source_ref: "ep_del03_eff_src",
      task_signature: { goal: effBundle.subtask.goal, applicable_scope: { allowed_effects: ["read", "write"] } },
      proposed_subtask: effBundle.subtask,
      proposed_option: effBundle.option,
      proposed_model: effBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_del03_eff",
    });
    const effRef = "host_event://stage-a-life/del03-eff-appr";
    await recordHostApprovalEvidence({
      evidence: {
        approval_kind: "policy_auto",
        evidence_ref: effRef,
        actor_ref: "host://stage-a-life/policy-engine",
        transition: "approval_registration",
        candidate_id: idEff.candidate_id,
        candidate_version: "2.1",
        package_hash: pkg.packageHash,
        namespace: "stage-a-life",
        principal_id: null,
        task_family: effBundle.subtask.goal,
        procedure_family: "read-only-note-del03-esc",
        effects: ["read", "write"],
        budget: { unit: "steps", limit: 20 },
        policy_id: activePolicy.policy_id,
        policy_version: activePolicy.policy_version,
      },
    });
    const effRes = await approveProceduralCandidate({
      candidate_id: idEff.candidate_id,
      actor: "host://stage-a-life/policy-engine",
      approval_ref: effRef,
    });
    expect(effRes.gate).toBe("blocked");
    expect(effRes.reason).toContain("policy_effects_exceeded");

    const budBundle = makeSkillBundle({
      suffix: "del03_bud",
      piRef: trustedRef,
      version: "2.2",
      subtaskId: seedBundle.subtask.subtask_id,
      parentOptionId: seedBundle.option.option_id,
      parentVersion: "1.0",
      originEventId: optionEventIdFor(seedExecKey),
    });
    budBundle.subtask.context = {
      namespace: "stage-a-life",
      principal_id: null,
      budget: { unit: "steps", limit: 999 },
    } as typeof budBundle.subtask.context;
    const idBud = await identifyProceduralCandidate({
      source_kind: "trajectory",
      source_ref: "ep_del03_bud_src",
      task_signature: { goal: budBundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: budBundle.subtask,
      proposed_option: budBundle.option,
      proposed_model: budBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_del03_bud",
    });
    const budRef = "host_event://stage-a-life/del03-bud-appr";
    await recordHostApprovalEvidence({
      evidence: {
        approval_kind: "policy_auto",
        evidence_ref: budRef,
        actor_ref: "host://stage-a-life/policy-engine",
        transition: "approval_registration",
        candidate_id: idBud.candidate_id,
        candidate_version: "2.2",
        package_hash: pkg.packageHash,
        namespace: "stage-a-life",
        principal_id: null,
        task_family: budBundle.subtask.goal,
        procedure_family: "read-only-note-del03-esc",
        effects: ["read"],
        budget: { unit: "steps", limit: 999 },
        policy_id: activePolicy.policy_id,
        policy_version: activePolicy.policy_version,
      },
    });
    const budRes = await approveProceduralCandidate({
      candidate_id: idBud.candidate_id,
      actor: "host://stage-a-life/policy-engine",
      approval_ref: budRef,
    });
    expect(budRes.gate).toBe("blocked");
    expect(budRes.reason).toContain("policy_budget_exceeded");

    // 3. Missing personal consent MUST block at identify
    const persBundle = makeSkillBundle({ suffix: "del03_pers", piRef: trustedRef, version: "2.3" });
    persBundle.subtask.context = {
      namespace: "stage-a-life",
      principal_id: "principal_alice",
      personal: true,
      consent: "denied",
    } as typeof persBundle.subtask.context;
    const persRes = await identifyProceduralCandidate({
      source_kind: "trajectory",
      source_ref: "ep_del03_pers_src",
      task_signature: { goal: persBundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: persBundle.subtask,
      proposed_option: persBundle.option,
      proposed_model: persBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_del03_pers",
    });
    expect(persRes.gate).toBe("blocked");
    expect(persRes.reason).toContain("missing_personal_consent");

    // 4. Unresolved conflict MUST block policy_auto approval
    const confBundle = makeSkillBundle({
      suffix: "del03_conf",
      piRef: trustedRef,
      version: "2.4",
      subtaskId: seedBundle.subtask.subtask_id,
      parentOptionId: seedBundle.option.option_id,
      parentVersion: "1.0",
      originEventId: optionEventIdFor(seedExecKey),
    });
    confBundle.subtask.context = {
      namespace: "stage-a-life",
      principal_id: null,
      conflict_refs: ["conflict_01"],
    } as typeof confBundle.subtask.context;
    const idConf = await identifyProceduralCandidate({
      source_kind: "trajectory",
      source_ref: "ep_del03_conf_src",
      task_signature: { goal: confBundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: confBundle.subtask,
      proposed_option: confBundle.option,
      proposed_model: confBundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_del03_conf",
    });
    const confRef = "host_event://stage-a-life/del03-conf-appr";
    await recordHostApprovalEvidence({
      evidence: {
        approval_kind: "policy_auto",
        evidence_ref: confRef,
        actor_ref: "host://stage-a-life/policy-engine",
        transition: "approval_registration",
        candidate_id: idConf.candidate_id,
        candidate_version: "2.4",
        package_hash: pkg.packageHash,
        namespace: "stage-a-life",
        principal_id: null,
        task_family: confBundle.subtask.goal,
        procedure_family: "read-only-note-del03-esc",
        effects: ["read"],
        budget: { unit: "steps", limit: 20 },
        policy_id: activePolicy.policy_id,
        policy_version: activePolicy.policy_version,
      },
    });
    const confRes = await approveProceduralCandidate({
      candidate_id: idConf.candidate_id,
      actor: "host://stage-a-life/policy-engine",
      approval_ref: confRef,
    });
    expect(confRes.gate).toBe("blocked");
    expect(confRes.reason).toContain("unresolved_conflict");

    // 5. Positive rollbackCapabilityRelease preserves null/uncalibrated semantics on new version
    const rbBundle = makeSkillBundle({
      suffix: "del03_esc_rb_v3",
      piRef: trustedRef,
      version: "3.0",
      subtaskId: seedBundle.subtask.subtask_id,
    });
    const rbIdPreview = deriveCandidateId({
      namespace: "stage-a-life",
      principal_id: null,
      idempotency_key: "idem_del03_esc_rb_v3",
    });
    const rbAppr = await issueOperatorApproval({
      evidenceRef: "host_event://stage-a-life/del03-esc-rb-v3",
      candidateId: rbIdPreview,
      bundle: rbBundle,
      packageHash: pkg.packageHash,
    });
    const rbRes = await rollbackCapabilityRelease({
      capability_key: "cap_del03_esc",
      target_prior_option_id: seedBundle.option.option_id,
      new_option_id: rbBundle.option.option_id,
      new_model_id: rbBundle.model.model_id,
      new_version: "3.0",
      actor: rbAppr.actorRef,
      approval_ref: rbAppr.evidenceRef,
      package_ref: SKILL_DIR,
      package_hash: pkg.packageHash,
      mandate: makeMandate([rbBundle.option.option_id]),
      idempotency_key: "idem_del03_esc_rb_v3",
      namespace: "stage-a-life",
    });
    expect(rbRes.gate).toBe("pass");
    const rbHistory = await listCapabilityHistory(rbBundle.option.option_id);
    expect(rbHistory).toHaveLength(1);
    expect(rbHistory[0]!.calibration).toMatchObject({
      status: "uncalibrated",
      observed: false,
      achievable_probability: null,
      prediction_error: null,
      eps_value: null,
    });
  });

  it("DEL-04 (0.6.0 Point 3): blocks source-episode settlement and cross-run duplicate verdicts without caller optional overrides", async () => {
    registerControlledOptionImplementation("skill", "read-only-note-del04-src@v1", async (args) => ({
      output: { key: "declared", value: String(args.note_value), read_only: true },
      evaluation: { scalar_reward: null },
    }));
    const pkg = await loadFixturePackage();
    const bundle = makeSkillBundle({ suffix: "del04_pre", piRef: "read-only-note-del04-src@v1" });
    const identified = await identifyProceduralCandidate({
      source_kind: "trajectory",
      source_ref: "ep_immutable_source_01",
      task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_del04_pre",
    });
    expect(identified.gate).toBe("pass");
    const opDel04 = await issueOperatorApproval({
      evidenceRef: "host_event://del04/pre",
      actorRef: "operator://fixture/owner",
      candidateId: identified.candidate_id,
      bundle,
      packageHash: pkg.packageHash,
    });
    expect((await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: opDel04.actorRef,
      approval_ref: opDel04.evidenceRef,
    })).gate).toBe("pass");
    expect((await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: pkg.packageHash,
      mandate: makeMandate([bundle.option.option_id]),
    })).gate).toBe("pass");
    await beginSubtaskExecution({
      subtask_event_id: "se_del04_pre",
      subtask_id: bundle.subtask.subtask_id,
      baseline_id: "del04-pre",
      mandate_json: makeMandate([bundle.option.option_id]),
    });
    await beginPlanRun({
      plan_run_id: "pr_del04_pre",
      subtask_event_id: "se_del04_pre",
      attempt: 1,
      host_type: "opencode",
      idempotency_key: "idem_pr_del04_pre",
      mapping_version: "stage-a-v0.6.0",
    });
    const execKey = "idem_exec_del04_src";
    expect((await submitPlannerDecision({
      plan_run_id: "pr_del04_pre",
      planner_id: plannerId,
      idempotency_key: execKey,
      state_snapshot_ref: "snap_del04_src",
      state_hash: sha256Hex("snap_del04_src"),
      decision: {
        decision: "execute",
        option_id: bundle.option.option_id,
        arguments: { note_value: "src-val" },
        rationale: "attempt source episode evaluation",
        evidence_refs: ["ep_immutable_source_01"],
        uncertainties: [],
      },
    })).gate).toBe("pass");
    const srcRun = {
      ...makeNativeLearningRun({
        runId: "lrun_del04_src",
        candidateId: identified.candidate_id,
        bundle,
        approvalRef: "host_event://del04/pre",
        optionEventId: optionEventIdFor(execKey),
        evaluationEpisodeId: "ep_immutable_source_01",
      }),
      learning_evidence_refs: ["other_learning_ref"],
    };
    // Caller deliberately omits source_episode_ids — settleCapability MUST still derive ep_immutable_source_01 from immutable candidate evidence
    const srcSettle = await settleCapability({
      option_id: bundle.option.option_id,
      learning_run: srcRun,
      arbiter: "operator://fixture/arbiter",
    });
    expect(srcSettle.gate).toBe("blocked");
  });

  it("Point 4 (0.6.0 unknown values): rejects synthesized calibrated measurements and preserves null/uncalibrated projections", async () => {
    const bundle = makeSkillBundle({ suffix: "unk04_pre", piRef: "read-only-note-unk@v1" });
    const badCalibratedModel = {
      ...bundle.model,
      achievable_probability: null as unknown as number,
      prediction_error: null as unknown as number,
      eps_value: null as unknown as number,
      eps_source: "empirical",
    };
    const identified = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: badCalibratedModel,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_unk04_pre",
    });
    expect(identified.gate).toBe("blocked");

    // Uncalibrated model projection keeps unknowns as null/uncalibrated, never 0 or 0.5 measurements
    const proj = projectModelCalibration({
      ...bundle.model,
      achievable_probability: 0,
      prediction_error: 0,
      eps_value: 0.5,
      eps_source: "uncalibrated",
      cost_model: { observed: false },
    });
    expect(proj.status).toBe("uncalibrated");
    expect(proj.observed).toBe(false);
    expect(proj.achievable_probability).toBeNull();
    expect(proj.prediction_error).toBeNull();
    expect(proj.eps_value).toBeNull();
    expect(proj.cost_model).toEqual({ observed: false, monetary: null, latency_ms: null });

    // Legacy wire placeholder 0.5 MUST NOT leak back as projected eps_value when evidence_spec.calibration records null
    const wireProj = projectModelCalibration({
      ...bundle.model,
      eps_source: "inferred-prior",
      eps_value: 0.5,
      evidence_spec: {
        calibration: {
          observed: false,
          eps_value: null,
        },
      },
    });
    expect(wireProj.observed).toBe(false);
    expect(wireProj.eps_value).toBeNull();
  });

  it("Point 2 (0.6.0 concrete_option scope & identify divergence): rejects divergent namespace/principal, missing namespace, and mismatched scope", async () => {
    const pkg = await loadFixturePackage();
    const bundle = makeSkillBundle({ suffix: "cscope", piRef: "read-only-note-cscope@v1" });

    // Divergent input.namespace vs proposed_subtask.context.namespace MUST block at identify
    const divNs = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      namespace: "tenant-other",
      idempotency_key: "idem_cscope_div_ns",
    });
    expect(divNs.gate).toBe("blocked");
    expect(divNs.reason).toContain("namespace mismatch");

    // Divergent input.principal_id vs proposed_subtask.context.principal_id MUST block at identify
    const divPrincipal = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      principal_id: "principal_alice",
      idempotency_key: "idem_cscope_div_principal",
    });
    expect(divPrincipal.gate).toBe("blocked");
    expect(divPrincipal.reason).toContain("principal_id mismatch");

    // Missing namespace everywhere MUST block instead of falling back to "default"
    const noNs = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: { ...bundle.subtask, context: {} },
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_cscope_no_ns",
    });
    expect(noNs.gate).toBe("blocked");
    expect(noNs.reason).toContain("missing required namespace");

    // Valid concrete_option candidate for wrong-scope registration checks
    const validId = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: bundle.subtask,
      proposed_option: bundle.option,
      proposed_model: bundle.model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_cscope_valid",
    });
    expect(validId.gate).toBe("pass");
    const opValid = await issueOperatorApproval({
      evidenceRef: "host_event://stage-a-life/cscope-op",
      candidateId: validId.candidate_id,
      bundle,
      packageHash: pkg.packageHash,
    });
    expect((await approveProceduralCandidate({
      candidate_id: validId.candidate_id,
      actor: opValid.actorRef,
      approval_ref: opValid.evidenceRef,
    })).gate).toBe("pass");

    const baseMandate = makeMandate([bundle.option.option_id]);
    const wrongNsReg = await registerApprovedCandidate({
      candidate_id: validId.candidate_id,
      package_hash: pkg.packageHash,
      mandate: baseMandate,
      trajectory_scope: {
        namespace: "wrong-namespace",
        principal_id: null,
        task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      },
    });
    expect(wrongNsReg.gate).toBe("blocked");
    expect(wrongNsReg.reason).toContain("namespace");

    const wrongPrincipalReg = await registerApprovedCandidate({
      candidate_id: validId.candidate_id,
      package_hash: pkg.packageHash,
      mandate: baseMandate,
      trajectory_scope: {
        namespace: "stage-a-life",
        principal_id: "principal_bob",
        task_signature: { goal: bundle.subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      },
    });
    expect(wrongPrincipalReg.gate).toBe("blocked");
    expect(wrongPrincipalReg.reason).toContain("principal_id");

    const wrongTaskReg = await registerApprovedCandidate({
      candidate_id: validId.candidate_id,
      package_hash: pkg.packageHash,
      mandate: baseMandate,
      trajectory_scope: {
        namespace: "stage-a-life",
        principal_id: null,
        task_signature: { goal: "completely different concrete task", applicable_scope: { allowed_effects: ["read"] } },
      },
    });
    expect(wrongTaskReg.gate).toBe("blocked");
    expect(wrongTaskReg.reason).toContain("task_signature");
  });
});
