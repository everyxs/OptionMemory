const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createServer } = require("node:net");
const { existsSync, writeFileSync } = require("node:fs");
const { mkdir, mkdtemp, readdir, readFile, rm, writeFile } = require("node:fs/promises");
const { resolve } = require("node:path");
const { MnesticClient } = require("../dist/memory/mnesticClient.js");
const { setMemoryClient } = require("../dist/api/memory.js");
const { registerPlanner } = require("../dist/api/planner-registry.js");
const { registerRule } = require("../dist/api/registry.js");
const { beginPlanRun, beginSubtaskExecution } = require("../dist/api/telemetry.js");
const { executeOptionMemoryTool } = require("../dist/api/tool-executor.js");
const { OPTIONMEMORY_TOOL_CONTRACTS } = require("../dist/api/tool-contracts.js");
const {
  activateCapabilityRelease,
  approveProceduralCandidate,
  computeSkillPackageHash,
  deriveCandidateProcedureFamily,
  deriveCandidateTaskFamily,
  identifyProceduralCandidate,
  recordHostApprovalEvidence,
  registerApprovedCandidate,
  revokeCapability,
  settleCapability,
} = require("../dist/api/procedural-candidates.js");
const {
  listActiveCapabilityMetadata,
  listCapabilityHistory,
} = require("../dist/api/capability-read.js");
const {
  computeNormalizedPolicyHash,
  computePredicateHash,
  deriveAuditId,
  deriveVerdictKey,
  sha256Hex,
  TRAJECTORY_POLICY_SCHEMA_VERSION,
} = require("../dist/runtime/learning-contracts.js");
const {
  OptionExecutor,
  optionEventIdFor,
  registerControlledNlFulfillmentHandler,
  registerControlledOptionImplementation,
  unregisterControlledNlFulfillmentHandler,
} = require("../dist/runtime/option-executor.js");
const { submitPlannerDecision } = require("../dist/runtime/planner.js");

const SKILL_DIR = "tests/fixtures/skills/read-only-note";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  const listener = createServer();
  await new Promise((res) => listener.listen(0, "127.0.0.1", res));
  const port = listener.address().port;
  await new Promise((res) => listener.close(res));
  return port;
}

async function waitReady(port, deadlineMs = 15_000) {
  const t0 = Date.now();
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { method: "HEAD" });
      if (res.ok) return;
    } catch {
      // wait
    }
    if (Date.now() - t0 > deadlineMs) throw new Error(`isolated mnestic server not ready on :${port}`);
    await sleep(200);
  }
}

async function applyAllSchemas(port) {
  const files = (await readdir(resolve("schema"))).filter((f) => f.endsWith(".cozo")).sort();
  for (const file of files) {
    const text = await readFile(resolve("schema", file), "utf8");
    for (const block of text.split(/\r?\n\s*\r?\n/)) {
      if (!block.split(/\r?\n/).some((line) => line.trim() && !line.trim().startsWith("#"))) continue;
      const res = await fetch(`http://127.0.0.1:${port}/text-query`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ script: block }),
      });
      const data = await res.json().catch(() => null);
      if (data?.message?.includes("conflicts with an existing one") || data?.message?.includes("already exists")) continue;
      assert.ok(res.ok && data?.ok !== false, `schema ${file} failed: ${data?.message ?? res.status}`);
    }
  }
}

async function startIsolatedRocks(dataDir, applySchema) {
  const port = await freePort();
  assert.notEqual(port, 9070, "refusing production port 9070");
  const exe = resolve(process.platform === "win32" ? "target/debug/mnestic-mem-adapter.exe" : "target/debug/mnestic-mem-adapter");
  assert.ok(existsSync(exe), `mnestic binary missing: ${exe}`);
  const child = spawn(exe, ["--engine", "rocksdb", "--data", dataDir, "--port", String(port)], { stdio: "ignore" });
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

async function main() {
  await mkdir(resolve(".data"), { recursive: true });
  const dataDir = await mkdtemp(resolve(".data/stage-a-lifecycle-accept-"));
  const noteRoot = await mkdtemp(resolve(".data/stage-a-lifecycle-note-"));
  let server;

  try {
    await writeFile(resolve(noteRoot, "sample-note.md"), "declared_value: acceptance-ok-42\n", "utf8");
    const skillMd = await readFile(resolve(SKILL_DIR, "SKILL.md"), "utf8");
    const scriptJs = await readFile(resolve(SKILL_DIR, "read-note.mjs"), "utf8");
    const packageFiles = [
      { relativePath: "SKILL.md", content: skillMd },
      { relativePath: "read-note.mjs", content: scriptJs },
    ];
    const packageHash = computeSkillPackageHash(packageFiles);
    const contentHash = sha256Hex(skillMd);

    server = await startIsolatedRocks(dataDir, true);
    let client = new MnesticClient({ endpoint: server.endpoint, timeoutMs: 30_000 });
    setMemoryClient(client);

    // Register controlled local read-only implementation
    registerControlledOptionImplementation("skill", "read-only-note@v1", async (args) => {
      const noteText = await readFile(resolve(noteRoot, String(args.note_path)), "utf8");
      const line = noteText.split(/\r?\n/).find((l) => l.startsWith(`${args.key}:`));
      if (!line) throw new Error(`key not found: ${args.key}`);
      return {
        output: { key: String(args.key), value: line.slice(String(args.key).length + 1).trim(), read_only: true },
        evaluation: { scalar_reward: null },
      };
    });

    const plannerId = "stage_a_accept_planner";
    await registerPlanner({
      planner_id: plannerId,
      claim: "Stage A lifecycle acceptance planner",
      layer: "planner",
      j_premise_ids: [],
      instructions_ref: "stage-a/accept/v1",
      instructions_version: "1.0",
      inference_ref: "acceptance-harness",
      context_policy: {},
      decision_schema: { type: "object" },
      tool_policy: {},
      budget_policy: { max_steps: 20 },
      eps_type: "confidence",
      eps_value: 0.5,
      eps_source: "uncalibrated",
      lin_source: "stage-a-acceptance",
      lin_version: "1.0",
      lin_theta: null,
      lin_actor: "acceptance",
      verify: "planner-schema-v0.1",
      status: "active",
    });

    const subtask = {
      subtask_id: "subtask_accept_read_note",
      goal: "Read one local note and return its declared value",
      context: { namespace: "stage-a-accept", principal_id: null },
      status: "active",
      utility_queries: 0,
      lin_source: "stage-a-acceptance",
      lin_version: "1.0",
      lin_theta: null,
      lin_actor: "acceptance",
    };
    const option = {
      option_id: "opt_accept_read_note_v1",
      claim: "Read one local note and return its declared value",
      layer: "option",
      option_type: "atomic",
      template_id: null,
      i_preconditions: {},
      pi_type: "skill",
      pi_ref: "read-only-note@v1",
      pi_fallback: "none",
      beta_success: {},
      beta_output_schema: { type: "object", required: ["key", "value", "read_only"] },
      rule_ref: null,
      j_premise_ids: [],
      eps_type: "confidence",
      eps_value: 0.5,
      eps_source: "uncalibrated",
      lin_source: "stage-a-acceptance",
      lin_version: "1.0",
      lin_theta: null,
      verify: "stage-a-governed",
      status: "probation",
      subtask_binding: subtask.subtask_id,
      model_binding: "model_accept_read_note_v1",
      input_schema: { type: "object", required: ["note_path", "key"] },
      created_at: 1700010000,
      parent_option_id: null,
      parent_version: null,
      origin_event_id: null,
    };
    const model = {
      model_id: "model_accept_read_note_v1",
      option_id: option.option_id,
      claim: "uncalibrated",
      layer: "model",
      achievable_probability: 0,
      calibration_history: [],
      prediction_error: 0,
      cost_model: { observed: false },
      theta_version: "1.0",
      estimated_initiation_region: "",
      eps_type: "confidence",
      eps_value: 0.5,
      eps_source: "uncalibrated",
      status: "probation",
      j_records: [],
      lin_source: "stage-a-acceptance",
      lin_version: "1.0",
      lin_theta: null,
      lin_actor: "acceptance",
      verify: "stage-a-governed",
      reasoning_spec: null,
      evidence_spec: { required: ["real"] },
      evaluation_spec: null,
    };
    const mandate = {
      scope: { option_ids: [option.option_id], allowed_effects: ["execute", "read"] },
      policy_version: "stage-a-v0.5.1",
      source_actor: "acceptance-operator",
      strength: "explicit",
      mode: "enforce",
      budget: { max_steps: 20, max_cost: 5 },
    };

    // 1. Identify candidate & verify no executable Option before approval + propose_option bypass blocked
    const identified = await identifyProceduralCandidate({
      source_kind: "skill",
      source_ref: `${SKILL_DIR}/SKILL.md`,
      task_signature: { goal: subtask.goal, applicable_scope: { allowed_effects: ["read"] } },
      proposed_subtask: subtask,
      proposed_option: option,
      proposed_model: model,
      package_ref: SKILL_DIR,
      evidence_mode: "sidecar",
      idempotency_key: "idem_accept_read_note_v1",
    });
    assert.equal(identified.gate, "pass");
    assert.equal((await new OptionExecutor().execute({
      option_id: option.option_id,
      planner_event_id: "pe_accept_unapproved",
      idempotency_key: "idem_accept_unapproved",
      mandate,
    })).gate, "blocked");
    assert.equal((await executeOptionMemoryTool("propose_option", option)).gate, "blocked");

    // 2. Approve via persisted host_event evidence, reject content_hash substitution, then register atomically
    const approvalRef = "host_event://stage-a-accept/appr-accept-v1";
    const approvalActor = "operator://stage-a-accept/owner";
    assert.equal((await recordHostApprovalEvidence({
      evidence: {
        approval_kind: "operator",
        evidence_ref: approvalRef,
        actor_ref: approvalActor,
        transition: "approval_registration",
        candidate_id: identified.candidate_id,
        candidate_version: option.lin_version,
        package_hash: packageHash,
        namespace: "stage-a-accept",
        principal_id: null,
        task_family: deriveCandidateTaskFamily({ goal: subtask.goal, applicable_scope: { allowed_effects: ["read"] } }),
        procedure_family: deriveCandidateProcedureFamily(option),
        effects: ["read"],
        budget: { unit: "steps", limit: 20 },
        policy_id: null,
        policy_version: null,
      },
    })).gate, "pass");
    const approved = await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: approvalActor,
      approval_ref: approvalRef,
    });
    assert.equal(approved.gate, "pass");
    assert.equal((await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: contentHash,
      content_hash: contentHash,
      mandate,
    })).gate, "blocked");
    const registered = await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: packageHash,
      mandate,
    });
    assert.equal(registered.gate, "pass");
    assert.equal(registered.option_id, option.option_id);
    assert.equal(registered.model_id, model.model_id);

    // 3. Governed real execution via Planner execute & STOMP verification
    const knowledgeBefore = (await client.listAllFactRows()).filter((r) => r.layer === "knowledge").length;
    assert.equal((await beginSubtaskExecution({
      subtask_event_id: "se_accept_01",
      subtask_id: subtask.subtask_id,
      baseline_id: "stage-a-accept",
      mandate_json: mandate,
    })).gate, "pass");
    assert.equal((await beginPlanRun({
      plan_run_id: "pr_accept_01",
      subtask_event_id: "se_accept_01",
      attempt: 1,
      host_type: "opencode",
      idempotency_key: "idem_pr_accept_01",
      mapping_version: "stage-a-v0.5.1",
    })).gate, "pass");

    const execIdem = "idem_exec_accept_01";
    const execResult = await submitPlannerDecision({
      plan_run_id: "pr_accept_01",
      planner_id: plannerId,
      idempotency_key: execIdem,
      state_snapshot_ref: "snap_accept_01",
      state_hash: sha256Hex("snap_accept_01"),
      decision: {
        decision: "execute",
        option_id: option.option_id,
        arguments: { note_path: "sample-note.md", key: "declared_value" },
        rationale: "execute governed read-only-note skill",
        evidence_refs: ["ep_accept_heldout_gamma"],
        uncertainties: [],
      },
    });
    assert.equal(execResult.gate, "pass");
    assert.equal(execResult.execution.status, "success");
    assert.equal(execResult.execution.output.value, "acceptance-ok-42");
    const optionEventId = optionEventIdFor(execIdem);

    // 4. Settle + active_release + live S2 metadata check
    const predHash = computePredicateHash({
      expected_effects: [{ field: "read_only", op: "eq", value: true }],
      failure_evidence: [{ field: "error", op: "ne", value: null }],
    });
    const auditInput = {
      candidate_id: identified.candidate_id,
      candidate_version: "1.0",
      evaluation_episode_id: "ep_accept_heldout_gamma",
      selected_option_event_id: optionEventId,
      predicate_hash: predHash,
    };
    const learningRun = {
      learning_run_id: "lrun_accept_01",
      candidate_id: identified.candidate_id,
      candidate_version: "1.0",
      evaluation_episode_id: "ep_accept_heldout_gamma",
      candidate: {
        candidate_kind: "concrete_option",
        subtask,
        option,
        model,
        premise_ids: [],
        package_ref: SKILL_DIR,
        approval_ref: approvalRef,
      },
      baseline_id: "stage-a-accept",
      learning_evidence_mode: "sidecar",
      evaluation_evidence_mode: "real",
      learning_evidence_refs: ["ep_accept_src_alpha"],
      held_out_evidence_refs: ["ep_accept_heldout_gamma"],
      audits: [{
        audit_id: deriveAuditId(auditInput),
        verdict_key: deriveVerdictKey({
          candidate_id: identified.candidate_id,
          candidate_version: "1.0",
          evaluation_episode_id: "ep_accept_heldout_gamma",
        }),
        ...auditInput,
        selected_option_id: option.option_id,
        compatibility_version: "compat-v0.1",
        evidence_mode: "real",
        status: "supporting",
        provenance_refs: [optionEventId],
      }],
      expected_transition: {
        pre_state_ref: "state_accept_pre",
        anticipated_post_state: { value: "acceptance-ok-42", read_only: true },
        actual_post_state: null,
        postconditions: ["declared_value_returned"],
        invariants: ["no_disk_mutation"],
        critique_ref: null,
        drift_ref: null,
      },
      observed_transition: {
        pre_state_ref: "state_accept_pre",
        anticipated_post_state: { value: "acceptance-ok-42", read_only: true },
        actual_post_state: { value: "acceptance-ok-42", read_only: true },
        postconditions: ["declared_value_returned"],
        invariants: ["no_disk_mutation"],
        critique_ref: null,
        drift_ref: null,
      },
      outcome: { status: "success", independent_evidence_ref: optionEventId, generator_score: null },
    };
    const settled = await settleCapability({
      option_id: option.option_id,
      learning_run: learningRun,
      arbiter: "domain-arbiter",
      source_episode_ids: ["ep_accept_src_alpha"],
    });
    assert.equal(settled.gate, "pass");

    const released = await activateCapabilityRelease({
      option_id: option.option_id,
      capability_key: "cap_accept_read_note",
      actor: "release-arbiter",
    });
    assert.equal(released.gate, "pass");
    const activeBeforeRestart = await listActiveCapabilityMetadata({ capability_key: "cap_accept_read_note" });
    assert.equal(activeBeforeRestart.length, 1);
    assert.equal(activeBeforeRestart[0].option_id, option.option_id);

    // 5. Restart isolated RocksDB and verify idempotent replay + zero duplicates
    await server.stop();
    server = await startIsolatedRocks(dataDir, false);
    client = new MnesticClient({ endpoint: server.endpoint, timeoutMs: 30_000 });
    setMemoryClient(client);

    assert.equal((await approveProceduralCandidate({
      candidate_id: identified.candidate_id,
      actor: approvalActor,
      approval_ref: approvalRef,
    })).reused, true);
    assert.equal((await registerApprovedCandidate({
      candidate_id: identified.candidate_id,
      package_hash: packageHash,
      mandate,
    })).reused, true);
    assert.equal((await activateCapabilityRelease({
      option_id: option.option_id,
      capability_key: "cap_accept_read_note",
      actor: "release-arbiter",
    })).reused, true);
    assert.equal((await client.listOptions()).length, 1);
    assert.equal((await client.listModels()).length, 1);

    // 6. Revoke and verify immediate hiding from active discovery + preserved history
    const revoked = await revokeCapability(option.option_id, "release-arbiter", "acceptance revoke verification");
    assert.equal(revoked.gate, "pass");
    assert.equal((await listActiveCapabilityMetadata({ capability_key: "cap_accept_read_note" })).length, 0);
    const history = await listCapabilityHistory(option.option_id);
    assert.equal(history.length, 1);
    assert.equal(history[0].asset_status, "revoked");
    assert.equal(history[0].model_status, "retracted");

    // 7. Controlled NL fulfillment check (missing handler blocked + direct tool blocked)
    const nlBase = {
      schema_version: TRAJECTORY_POLICY_SCHEMA_VERSION,
      policy_id: "pol_accept_nl",
      version: "0.1.0",
      condition: "missing ref",
      policy_text: "Ask user to confirm ref.",
      trajectory_scope: {
        namespace: "stage-a-accept",
        principal_id: null,
        task_signature: { goal: "confirm missing ref" },
        episode_pattern: "accept_nl_*",
        proximity: ["ep_nl_accept_src"],
      },
      compatible_actions: [{ pi_type: "natural_language", pi_ref: "pol_accept_nl@v1", action_type: "ask" }],
      declared_effects: ["planner_ask_only"],
      expected_effects: [{ field: "decision", op: "eq", value: "ask" }],
      failure_evidence: [{ field: "direct_tool_call", op: "eq", value: true }],
      source_episode_ids: ["ep_nl_accept_src"],
      parent_policy_refs: [],
    };
    const nlPkg = {
      ...nlBase,
      provenance: {
        generator_ref: "extractor_v0.1",
        validator_version: "validator_v0.1",
        merge_rule_version: null,
        normalized_policy_hash: computeNormalizedPolicyHash(nlBase),
      },
    };
    const nlId = await identifyProceduralCandidate({
      candidate_kind: "trajectory_policy",
      source_kind: "trajectory",
      source_ref: "ep_nl_accept_src",
      task_signature: nlBase.trajectory_scope.task_signature,
      proposed_subtask: { ...subtask, subtask_id: "subtask_accept_nl" },
      proposed_option: {
        ...option,
        option_id: "opt_accept_nl_v1",
        subtask_binding: "subtask_accept_nl",
        model_binding: "model_accept_nl_v1",
        lin_version: "0.1.0",
        pi_type: "natural_language",
        pi_ref: "pol_accept_nl@v1",
        beta_output_schema: { type: "object", required: ["decision"] },
        input_schema: { type: "object" },
      },
      proposed_model: { ...model, model_id: "model_accept_nl_v1", option_id: "opt_accept_nl_v1", lin_version: "0.1.0" },
      package_ref: "pkg://pol_accept_nl@0.1.0",
      evidence_mode: "sidecar",
      namespace: "stage-a-accept",
      idempotency_key: "idem_accept_nl_v1",
    });
    assert.equal(nlId.gate, "pass");
    const nlApprovalRef = "host_event://stage-a-accept/appr-accept-nl";
    const nlApprovalActor = "operator://stage-a-accept/owner";
    assert.equal((await recordHostApprovalEvidence({
      evidence: {
        approval_kind: "operator",
        evidence_ref: nlApprovalRef,
        actor_ref: nlApprovalActor,
        transition: "approval_registration",
        candidate_id: nlId.candidate_id,
        candidate_version: "0.1.0",
        package_hash: nlPkg.provenance.normalized_policy_hash,
        namespace: "stage-a-accept",
        principal_id: null,
        task_family: deriveCandidateTaskFamily(nlBase.trajectory_scope.task_signature),
        procedure_family: "pol_accept_nl",
        effects: nlBase.declared_effects,
        budget: { unit: "steps", limit: 10 },
        policy_id: null,
        policy_version: null,
      },
    })).gate, "pass");
    assert.equal((await approveProceduralCandidate({
      candidate_id: nlId.candidate_id,
      actor: nlApprovalActor,
      approval_ref: nlApprovalRef,
      policy_package: nlPkg,
    })).gate, "pass");
    const nlMandate = {
      scope: {
        option_ids: ["opt_accept_nl_v1"],
        allowed_effects: ["execute", "planner_ask_only"],
        expected_package_hash: nlPkg.provenance.normalized_policy_hash,
      },
      policy_version: "stage-a-v0.5.1",
      source_actor: "acceptance-operator",
      strength: "explicit",
      mode: "enforce",
      budget: { max_steps: 10, max_tokens: 500 },
    };
    assert.equal((await registerApprovedCandidate({
      candidate_id: nlId.candidate_id,
      package_hash: nlPkg.provenance.normalized_policy_hash,
      policy_package: nlPkg,
      mandate: nlMandate,
    })).gate, "pass");

    assert.equal((await beginSubtaskExecution({
      subtask_event_id: "se_accept_nl",
      subtask_id: "subtask_accept_nl",
      baseline_id: "stage-a-accept",
      mandate_json: nlMandate,
    })).gate, "pass");
    assert.equal((await beginPlanRun({
      plan_run_id: "pr_accept_nl",
      subtask_event_id: "se_accept_nl",
      attempt: 1,
      host_type: "opencode",
      idempotency_key: "idem_pr_accept_nl",
      mapping_version: "stage-a-v0.5.1",
    })).gate, "pass");

    assert.equal((await submitPlannerDecision({
      plan_run_id: "pr_accept_nl",
      planner_id: plannerId,
      idempotency_key: "idem_nl_accept_missing_handler",
      state_snapshot_ref: "snap_nl_accept_1",
      state_hash: sha256Hex("snap_nl_accept_1"),
      decision: {
        decision: "execute",
        option_id: "opt_accept_nl_v1",
        arguments: {},
        rationale: "verify missing handler blocks",
        evidence_refs: ["ep_nl_accept_eval"],
        uncertainties: [],
      },
    })).gate, "blocked");

    registerControlledNlFulfillmentHandler("pol_accept_nl@v1", async () => ({
      output: { decision: "ask", direct_tool_call: true },
    }));
    assert.equal((await submitPlannerDecision({
      plan_run_id: "pr_accept_nl",
      planner_id: plannerId,
      idempotency_key: "idem_nl_accept_direct_tool",
      state_snapshot_ref: "snap_nl_accept_2",
      state_hash: sha256Hex("snap_nl_accept_2"),
      decision: {
        decision: "execute",
        option_id: "opt_accept_nl_v1",
        arguments: {},
        rationale: "verify direct NL tool call blocks",
        evidence_refs: ["ep_nl_accept_eval"],
        uncertainties: [],
      },
    })).gate, "blocked");
    unregisterControlledNlFulfillmentHandler("pol_accept_nl@v1");

    // 8. Verify S3 trichotomy, R4 blocked, and 7 memory-governance tools unchanged
    const knowledgeAfter = (await client.listAllFactRows()).filter((r) => r.layer === "knowledge").length;
    assert.equal(knowledgeAfter, knowledgeBefore, "outcomes/calibration leaked into declarative knowledge facts");
    assert.equal(Object.keys(OPTIONMEMORY_TOOL_CONTRACTS).length, 7);
    assert.equal((await registerRule({
      rule_id: "R4",
      horn_body: "a(X)",
      horn_head: "delta(X)",
      opt_i: {},
      opt_pi: {},
      opt_beta: {},
      layer: "rule",
      lin_source: "acceptance",
      lin_version: "1.0",
      lin_theta: null,
      lin_actor: "acceptance",
      status: "in",
    })).gate, "blocked");

    const result = {
      gate: "pass",
      verifiedAt: new Date().toISOString(),
      endpoint: server.endpoint,
      specVersion: "0.6.0",
      checks: {
        unapproved_and_bypass_blocked: true,
        content_hash_rejected_package_hash_verified: true,
        atomic_option_model_registration: true,
        real_stomp_execution_recorded: true,
        settle_and_single_active_release: true,
        rocksdb_restart_idempotent_replay: true,
        revoke_hides_active_and_preserves_history: true,
        nl_missing_handler_and_direct_tool_blocked: true,
        s3_trichotomy_preserved: true,
        r4_and_seven_tools_unchanged: true,
      },
      ids: {
        candidateId: identified.candidate_id,
        approvalEventId: approved.approval_event_id,
        approvalRef,
        optionId: option.option_id,
        modelId: model.model_id,
        optionEventId,
        settleEventId: settled.event_id,
        verdictKeys: settled.verdict_keys,
        releaseEventId: released.release_id,
        revokeEventId: revoked.event_id,
        demotionEventId: revoked.demotion_event_id,
        nlCandidateId: nlId.candidate_id,
        nlApprovalRef,
      },
    };
    writeFileSync(resolve(".data/stage-a-lifecycle-acceptance-result.json"), JSON.stringify(result, null, 2), "utf8");
    console.log(JSON.stringify(result, null, 2));
    console.log("STAGE_A_LIFECYCLE_PASS");
  } finally {
    if (server) await server.stop();
    await rm(dataDir, { recursive: true, force: true });
    await rm(noteRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
