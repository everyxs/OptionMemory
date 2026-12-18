import { execFile } from "node:child_process";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { setMemoryClient } from "../src/api/memory";
import { registerRule } from "../src/api/registry";
import { OPTIONMEMORY_TOOL_CONTRACTS } from "../src/api/tool-contracts";
import {
  JUSTIFICATION_COLUMNS,
  MODEL_COLUMNS,
  OPTION_COLUMNS,
  SUBTASK_COLUMNS,
} from "../src/memory/assets";
import { MnesticClient } from "../src/memory/mnesticClient";
import { FACT_COLUMNS } from "../src/memory/schema";
import {
  computeNormalizedPolicyHash,
  computePredicateHash,
  deriveAuditId,
  deriveCandidateId,
  deriveVerdictKey,
  FIXED_HORN_RULES_VERSION,
  LEARNING_CONTRACTS_SPEC_VERSION,
  PROCEDURAL_CANDIDATE_COLUMNS,
  PROCEDURAL_CANDIDATE_SCHEMA_SPEC,
  projectPublicOptionMetadata,
  TRAJECTORY_POLICY_SCHEMA_VERSION,
  validateFixedHornConsequence,
  validateFixedHornRuleBoundary,
  validateInitialCandidateRow,
  validateLearningRunForRelease,
  validateLearningRunIndependence,
  validatePrequentialAudit,
  validatePublicOptionProjection,
  validateTrajectoryPolicyPackage,
  validateWhyProvenanceChain,
  type LearningRun,
  type PrequentialAudit,
  type ProceduralCandidateRow,
  type StateTransition,
  type TrajectoryPolicyPackage,
  type WhyProvenanceLink,
} from "../src/runtime/learning-contracts";
import { OptionExecutor } from "../src/runtime/option-executor";
import { summarizeR3CertificationEvidence } from "../src/runtime/r3RefRepair";
import r3Fixture from "./fixtures/r3_ref_repair_01/fixture.json";

const exec = promisify(execFile);

const ROCKS_TEST_PORT = 9182;
const MEM_TEST_PORT = 9183;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface IsolatedServer {
  endpoint: string;
  directory: string | null;
  stop: (options?: { preserve?: boolean }) => Promise<void>;
}

async function waitReady(port: number, deadlineMs = 15_000): Promise<void> {
  const started = Date.now();
  for (;;) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`, { method: "HEAD" });
      if (res.ok) return;
    } catch {
      // Wait for server startup.
    }
    if (Date.now() - started > deadlineMs) {
      throw new Error(`Isolated mnestic server not ready on :${port}`);
    }
    await sleep(200);
  }
}

async function terminateChild(child: ChildProcess): Promise<void> {
  if (process.platform === "win32" && child.pid) {
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    await new Promise((res) => killer.once("exit", res));
    return;
  }
  child.kill();
  await Promise.race([
    new Promise((res) => child.once("exit", res)),
    sleep(2000),
  ]);
}

async function applyBaseSchemas(port: number, includeSchema14 = false): Promise<void> {
  const endpoint = `http://127.0.0.1:${port}/text-query`;
  const dir = resolve("schema");
  const files = (await readdir(dir))
    .filter((f) => f.endsWith(".cozo") && (includeSchema14 || f !== "14_procedural_candidates.cozo"))
    .sort();
  for (const file of files) {
    const text = await readFile(resolve(dir, file), "utf8");
    for (const block of text.split(/\r?\n\s*\r?\n/)) {
      const hasStatement = block
        .split(/\r?\n/)
        .some((line) => line.trim().length > 0 && !line.trim().startsWith("#"));
      if (!hasStatement) continue;
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ script: block }),
      });
      const data: any = await res.json().catch(() => null);
      if (data?.message?.includes("conflicts with an existing one") || data?.message?.includes("already exists")) {
        continue;
      }
      if (!res.ok || data?.ok === false) {
        throw new Error(`apply schema ${file} failed: ${data?.message ?? res.status}`);
      }
    }
  }
}

async function startIsolatedServer(options: {
  engine: "mem" | "rocksdb";
  port: number;
  existingDirectory?: string;
  applySchema?: boolean;
  includeSchema14?: boolean;
}): Promise<IsolatedServer> {
  const exe = resolve(
    process.platform === "win32"
      ? "target/debug/mnestic-mem-adapter.exe"
      : "target/debug/mnestic-mem-adapter",
  );
  if (!existsSync(exe)) throw new Error(`mnestic adapter binary not found: ${exe}`);

  let directory: string | null = null;
  const spawnArgs: string[] = [];
  if (options.engine === "rocksdb") {
    await mkdir(resolve(".data"), { recursive: true });
    directory = options.existingDirectory ?? await mkdtemp(resolve(".data/stage-a-migration-test-"));
    spawnArgs.push("--engine", "rocksdb", "--data", directory, "--port", String(options.port));
  } else {
    spawnArgs.push("--port", String(options.port));
  }

  const child = spawn(exe, spawnArgs, { stdio: "ignore" });
  try {
    await waitReady(options.port);
    if (options.applySchema !== false) {
      await applyBaseSchemas(options.port, options.includeSchema14 === true);
    }
  } catch (error) {
    await terminateChild(child);
    if (directory && !options.existingDirectory) {
      await rm(directory, { recursive: true, force: true });
    }
    throw error;
  }

  return {
    endpoint: `http://127.0.0.1:${options.port}/text-query`,
    directory,
    stop: async (stopOptions = {}) => {
      await terminateChild(child);
      if (directory && !stopOptions.preserve) {
        await rm(directory, { recursive: true, force: true });
      }
    },
  };
}

const legacySubtask = {
  subtask_id: "legacy_subtask",
  goal: "parse legacy CSV materials",
  context: { namespace: "stage-a-legacy", domain: "materials" },
  status: "active",
  utility_queries: 0,
  lin_source: "legacy",
  lin_version: "1.0",
  lin_theta: null,
  lin_actor: "legacy-seed",
};

const legacyOption = {
  option_id: "legacy_parse_csv",
  claim: "legacy CSV parser option",
  layer: "option",
  option_type: "atomic",
  template_id: null,
  i_preconditions: {},
  pi_type: "parse",
  pi_ref: "materials-csv@v1",
  pi_fallback: "none",
  beta_success: {},
  beta_output_schema: {},
  rule_ref: null,
  j_premise_ids: [],
  eps_type: "confidence",
  eps_value: 0.5,
  eps_source: "uncalibrated",
  lin_source: "legacy",
  lin_version: "1.0",
  lin_theta: null,
  verify: "settlement+rollout_success",
  status: "probation",
  subtask_binding: "legacy_subtask",
  model_binding: "legacy_model_parse_csv",
  input_schema: { type: "object", required: ["csv_path"] },
  created_at: 1700000000,
  parent_option_id: null,
  parent_version: null,
  origin_event_id: null,
};

const legacyModel = {
  model_id: "legacy_model_parse_csv",
  option_id: "legacy_parse_csv",
  claim: "uncalibrated",
  layer: "model",
  achievable_probability: 0,
  calibration_history: [],
  prediction_error: 0,
  cost_model: {},
  theta_version: "1.0",
  estimated_initiation_region: "",
  eps_type: "confidence",
  eps_value: 0.5,
  eps_source: "uncalibrated",
  status: "probation",
  j_records: [],
  lin_source: "legacy",
  lin_version: "1.0",
  lin_theta: null,
  lin_actor: "legacy-seed",
  verify: "settlement+rollout_success",
  reasoning_spec: null,
  evidence_spec: null,
  evaluation_spec: null,
};

async function putRows(
  client: MnesticClient,
  table: string,
  key: string,
  columns: readonly string[],
  rows: Record<string, unknown>[],
): Promise<void> {
  if (rows.length === 0) return;
  const valueColumns = columns.slice(1).join(", ");
  await client.execute(`?[${columns.join(", ")}] <- $rows :put ${table} {${key} => ${valueColumns}}`, {
    rows: rows.map((row) => columns.map((col) => row[col])),
  });
}

async function seedLegacyRocksData(client: MnesticClient): Promise<void> {
  await putRows(client, "subtasks", "subtask_id", SUBTASK_COLUMNS, [legacySubtask]);
  await putRows(client, "options", "option_id", OPTION_COLUMNS, [legacyOption]);
  await putRows(client, "models", "model_id", MODEL_COLUMNS, [legacyModel]);

  const now = 1700000000;
  const factRows = r3Fixture.facts.map((fact) => ({
    id: fact.id,
    predicate: fact.predicate,
    args: fact.args,
    claim: fact.claim,
    layer: fact.layer,
    j_premise_ids: fact.jPremiseIds,
    j_rule_id: fact.jRuleId,
    eps_type: fact.epsType,
    eps_value: fact.epsValue,
    eps_source: fact.epsSource,
    lin_source: fact.linSource,
    lin_version: fact.linVersion,
    lin_theta: fact.linTheta,
    lin_actor: fact.linActor,
    verify: fact.verify,
    status: fact.status,
    embedding: null,
    created_at: now,
    updated_at: now,
  }));
  await putRows(client, "facts", "id", FACT_COLUMNS, factRows);

  setMemoryClient(client);
  await registerRule(r3Fixture.rule);
  await putRows(
    client,
    "justifications",
    "id",
    JUSTIFICATION_COLUMNS,
    r3Fixture.justifications.map((row) => ({ ...row })),
  );
}

async function runMigrationCli(args: string[]): Promise<{
  exitCode: number;
  stdout: string;
  stderr: string;
  json: any;
}> {
  try {
    const res = await exec(process.execPath, ["scripts/migrate_stage_a_candidates.ts", ...args]);
    return {
      exitCode: 0,
      stdout: res.stdout,
      stderr: res.stderr,
      json: JSON.parse(res.stdout),
    };
  } catch (err: any) {
    const stdout = String(err.stdout ?? "");
    const stderr = String(err.stderr ?? "");
    let json: any = null;
    try {
      json = JSON.parse(stdout || stderr);
    } catch {
      json = null;
    }
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout,
      stderr,
      json,
    };
  }
}

async function listBaseRelations(client: MnesticClient): Promise<string[]> {
  const res = await client.execute("::relations");
  const nameIdx = res.headers.indexOf("name");
  const levelIdx = res.headers.indexOf("access_level");
  return res.rows
    .filter((row) => (levelIdx >= 0 ? row[levelIdx] !== "index" : !String(row[nameIdx]).includes(":")))
    .map((row) => String(row[nameIdx]))
    .sort();
}

async function insertCandidateIdempotently(
  client: MnesticClient,
  candidate: ProceduralCandidateRow,
): Promise<{ candidate_id: string; reused: boolean; count: number; updated_at: number }> {
  const cols = PROCEDURAL_CANDIDATE_COLUMNS;
  const existing = await client.execute(
    `?[${cols.join(", ")}] := *procedural_candidates{${cols.join(", ")}}, idempotency_key == $idempotency_key`,
    { idempotency_key: candidate.idempotency_key },
  );
  if (existing.rows.length > 0) {
    const row = existing.rows[0]!;
    const countRes = await client.execute("?[count(candidate_id)] := *procedural_candidates{candidate_id}");
    return {
      candidate_id: String(row[existing.headers.indexOf("candidate_id")]),
      reused: true,
      count: Number(countRes.rows[0]![0]),
      updated_at: Number(row[existing.headers.indexOf("updated_at")]),
    };
  }
  await putRows(client, "procedural_candidates", "candidate_id", cols, [
    candidate as unknown as Record<string, unknown>,
  ]);
  const countRes = await client.execute("?[count(candidate_id)] := *procedural_candidates{candidate_id}");
  return {
    candidate_id: candidate.candidate_id,
    reused: false,
    count: Number(countRes.rows[0]![0]),
    updated_at: candidate.updated_at,
  };
}

function makeSampleCandidate(overrides: Partial<ProceduralCandidateRow> = {}): ProceduralCandidateRow {
  const namespace = "stage-a-test";
  const idempotency_key = overrides.idempotency_key ?? "idem_concrete_01";
  const candidate_id = overrides.candidate_id ?? deriveCandidateId({ namespace, idempotency_key });
  const candidate_kind = overrides.candidate_kind ?? "concrete_option";
  const piType = candidate_kind === "trajectory_policy" ? "natural_language" : "parse";
  const optionId = candidate_kind === "trajectory_policy" ? "cand_opt_nl_01" : "cand_opt_code_01";
  const modelId = candidate_kind === "trajectory_policy" ? "cand_model_nl_01" : "cand_model_code_01";
  return {
    candidate_id,
    candidate_kind,
    source_kind: "trajectory",
    source_ref: "episode_source_01",
    task_signature: {
      goal: "repair incomplete markdown lineage",
      input_schema: { type: "object" },
      output_schema: { type: "object" },
      applicable_scope: { project: "OptionMemory", allowed_effects: ["memory_projection_read"] },
      premise_ids: [],
    },
    proposed_subtask: {
      ...legacySubtask,
      subtask_id: `proposed_${candidate_id}`,
      context: { namespace, principal_id: null },
    },
    proposed_option: {
      ...legacyOption,
      option_id: optionId,
      pi_type: piType,
      pi_ref: candidate_kind === "trajectory_policy" ? "policy_nl_lineage@v1" : "markdown-note@v1",
      model_binding: modelId,
      subtask_binding: `proposed_${candidate_id}`,
      parent_option_id: "legacy_parse_csv",
      parent_version: "1.0",
      origin_event_id: "opt_evt_source_01",
    },
    proposed_model: {
      ...legacyModel,
      model_id: modelId,
      option_id: optionId,
    },
    package_ref: candidate_kind === "trajectory_policy" ? "pkg://policy_nl_lineage@v1" : "pkg://markdown-note@v1",
    package_hash: null,
    approval_ref: null,
    status: "proposed",
    evidence_mode: "sidecar",
    idempotency_key,
    created_at: 1700000100,
    updated_at: 1700000100,
    ...overrides,
  };
}

describe("PR01A Stage A schema 14 migration and contracts", () => {
  it("MIG-01: migrates, reruns idempotently, and rolls back cleanly on isolated Mem and RocksDB", async () => {
    const memDummyDir = await mkdtemp(resolve(".data/stage-a-mem-dummy-"));
    const memBackupDir = `${memDummyDir}-backup`;
    const rocksBackupDir = await mkdtemp(resolve(".data/stage-a-rocks-backup-"));
    await rm(rocksBackupDir, { recursive: true, force: true });

    let memServer: IsolatedServer | undefined;
    let rocksServer: IsolatedServer | undefined;
    let rocksDataDir: string | undefined;

    try {
      // 1. Empty isolated Mem instance (schemas 01..13)
      memServer = await startIsolatedServer({ engine: "mem", port: MEM_TEST_PORT, includeSchema14: false });
      const memClient = new MnesticClient({ endpoint: memServer.endpoint });

      const memFirst = await runMigrationCli([
        "--data", memDummyDir,
        "--backup", memBackupDir,
        "--endpoint", memServer.endpoint,
        "--yes",
      ]);
      expect(memFirst.exitCode).toBe(0);
      expect(memFirst.json).toMatchObject({
        status: "migrated",
        reused: false,
        candidateCount: 0,
        relationsAdded: ["procedural_candidates"],
      });
      expect(memFirst.json.warnings).toEqual([
        expect.stringContaining("--endpoint serves --data"),
        expect.stringContaining("controlled, quiescent, isolated migrations"),
      ]);

      const cols = await memClient.execute("::columns procedural_candidates");
      const colNameIdx = cols.headers.indexOf("column");
      const colTypeIdx = cols.headers.indexOf("type");
      const colKeyIdx = cols.headers.indexOf("is_key");
      expect(cols.rows.map((r) => ({
        name: r[colNameIdx],
        type: r[colTypeIdx],
        isKey: r[colKeyIdx],
      }))).toEqual(
        PROCEDURAL_CANDIDATE_SCHEMA_SPEC.columns.map((c) => ({
          name: c.name,
          type: c.type,
          isKey: c.isKey,
        })),
      );

      const idxs = await memClient.execute("::indices procedural_candidates");
      const idxNameIdx = idxs.headers.indexOf("name");
      expect(idxs.rows.map((r) => String(r[idxNameIdx])).sort()).toEqual(["idempotency_idx", "status_idx"]);

      const memRerun = await runMigrationCli([
        "--data", memDummyDir,
        "--backup", memBackupDir,
        "--endpoint", memServer.endpoint,
        "--yes",
      ]);
      expect(memRerun.exitCode).toBe(0);
      expect(memRerun.json).toMatchObject({ status: "migrated", reused: true, candidateCount: 0, relationsAdded: [] });
      const idxsAfterRerun = await memClient.execute("::indices procedural_candidates");
      expect(idxsAfterRerun.rows).toEqual(idxs.rows);

      const memRollback = await runMigrationCli([
        "--data", memDummyDir,
        "--backup", memBackupDir,
        "--endpoint", memServer.endpoint,
        "--rollback",
        "--yes",
      ]);
      expect(memRollback.exitCode).toBe(0);
      expect(memRollback.json).toMatchObject({ status: "rolled_back", rollbackStatus: "rolled_back" });
      expect(await listBaseRelations(memClient)).not.toContain("procedural_candidates");
      await memServer.stop();
      memServer = undefined;

      // 2. Existing seeded isolated RocksDB copy (schemas 01..13)
      rocksServer = await startIsolatedServer({ engine: "rocksdb", port: ROCKS_TEST_PORT, includeSchema14: false });
      rocksDataDir = rocksServer.directory!;
      const rocksClient = new MnesticClient({ endpoint: rocksServer.endpoint });
      await seedLegacyRocksData(rocksClient);

      const rocksFirst = await runMigrationCli([
        "--data", rocksDataDir,
        "--backup", rocksBackupDir,
        "--endpoint", rocksServer.endpoint,
        "--yes",
      ]);
      expect(rocksFirst.exitCode).toBe(0);
      expect(rocksFirst.json).toMatchObject({
        status: "migrated",
        reused: false,
        optionCount: 1,
        modelCount: 1,
        candidateCount: 0,
        relationsAdded: ["procedural_candidates"],
      });

      const rocksRerun = await runMigrationCli([
        "--data", rocksDataDir,
        "--backup", rocksBackupDir,
        "--endpoint", rocksServer.endpoint,
        "--yes",
      ]);
      expect(rocksRerun.exitCode).toBe(0);
      expect(rocksRerun.json).toMatchObject({ status: "migrated", reused: true, candidateCount: 0 });

      // Restart RocksDB and confirm schema 14 persists
      await rocksServer.stop({ preserve: true });
      rocksServer = await startIsolatedServer({
        engine: "rocksdb",
        port: ROCKS_TEST_PORT,
        existingDirectory: rocksDataDir,
        applySchema: false,
      });
      expect(await listBaseRelations(new MnesticClient({ endpoint: rocksServer.endpoint }))).toContain("procedural_candidates");

      // Non-empty procedural_candidates rollback must fail closed with reconcile_required
      const cand = makeSampleCandidate({ idempotency_key: "idem_mig01_guard" });
      await insertCandidateIdempotently(new MnesticClient({ endpoint: rocksServer.endpoint }), cand);
      const nonEmptyRollback = await runMigrationCli([
        "--data", rocksDataDir,
        "--backup", rocksBackupDir,
        "--endpoint", rocksServer.endpoint,
        "--rollback",
        "--yes",
      ]);
      expect(nonEmptyRollback.exitCode).not.toBe(0);
      expect(nonEmptyRollback.json?.status).toBe("reconcile_required");
      const countAfterBlockedRollback = await new MnesticClient({ endpoint: rocksServer.endpoint }).execute(
        "?[count(candidate_id)] := *procedural_candidates{candidate_id}",
      );
      expect(Number(countAfterBlockedRollback.rows[0]![0])).toBe(1);

      // Offline physical restore from untouched backup restores pre-migration state
      await rocksServer.stop({ preserve: true });
      rocksServer = undefined;
      const offlineRestore = await runMigrationCli([
        "--data", rocksDataDir,
        "--backup", rocksBackupDir,
        "--endpoint", `http://127.0.0.1:${ROCKS_TEST_PORT}/text-query`,
        "--rollback",
        "--offline",
        "--yes",
      ]);
      expect(offlineRestore.exitCode).toBe(0);
      expect(offlineRestore.json).toMatchObject({ status: "rolled_back", rollbackStatus: "restored_from_backup" });

      rocksServer = await startIsolatedServer({
        engine: "rocksdb",
        port: ROCKS_TEST_PORT,
        existingDirectory: rocksDataDir,
        applySchema: false,
      });
      const restoredClient = new MnesticClient({ endpoint: rocksServer.endpoint });
      expect(await listBaseRelations(restoredClient)).not.toContain("procedural_candidates");
      expect((await restoredClient.getOptionById("legacy_parse_csv")).rows).toHaveLength(1);

      // Re-migrate and run online empty rollback
      const remigrate = await runMigrationCli([
        "--data", rocksDataDir,
        "--backup", rocksBackupDir,
        "--endpoint", rocksServer.endpoint,
        "--yes",
      ]);
      expect(remigrate.exitCode).toBe(0);
      expect(remigrate.json).toMatchObject({ status: "migrated", reused: false });

      const onlineRollback = await runMigrationCli([
        "--data", rocksDataDir,
        "--backup", rocksBackupDir,
        "--endpoint", rocksServer.endpoint,
        "--rollback",
        "--yes",
      ]);
      expect(onlineRollback.exitCode).toBe(0);
      expect(onlineRollback.json).toMatchObject({ status: "rolled_back", rollbackStatus: "rolled_back" });
      expect(await listBaseRelations(restoredClient)).not.toContain("procedural_candidates");
    } finally {
      if (memServer) await memServer.stop();
      if (rocksServer) await rocksServer.stop();
      if (rocksDataDir) await rm(rocksDataDir, { recursive: true, force: true });
      await rm(memDummyDir, { recursive: true, force: true });
      await rm(memBackupDir, { recursive: true, force: true });
      await rm(rocksBackupDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("MIG-02 & NEG-MIG: preserves historical IDs, bindings, facts, J/<, R4, 97-boundary, tools, and creates no forbidden relations", async () => {
    const backupDir = await mkdtemp(resolve(".data/stage-a-mig02-backup-"));
    await rm(backupDir, { recursive: true, force: true });
    let server: IsolatedServer | undefined;

    try {
      server = await startIsolatedServer({ engine: "rocksdb", port: ROCKS_TEST_PORT, includeSchema14: false });
      const client = new MnesticClient({ endpoint: server.endpoint });
      await seedLegacyRocksData(client);

      const relationsBefore = await listBaseRelations(client);
      const beforeFacts = await client.execute("?[id] := *facts{id} :order id");
      const beforeJusts = await client.execute("?[id] := *justifications{id} :order id");
      const beforeSidecarCount = await client.execute("?[count(sidecar_event_id)] := *sidecar_event{sidecar_event_id}");
      const beforeDocsCount = await client.execute("?[count(document_id)] := *memory_documents{document_id}");

      const migrated = await runMigrationCli([
        "--data", server.directory!,
        "--backup", backupDir,
        "--endpoint", server.endpoint,
        "--yes",
      ]);
      expect(migrated.exitCode).toBe(0);

      // Historical assets and bindings unchanged
      const optRes = await client.getOptionById("legacy_parse_csv");
      const modRes = await client.getModelById("legacy_model_parse_csv");
      expect(optRes.rows).toHaveLength(1);
      expect(modRes.rows).toHaveLength(1);
      expect(optRes.rows[0]![optRes.headers.indexOf("model_binding")]).toBe("legacy_model_parse_csv");
      expect(optRes.rows[0]![optRes.headers.indexOf("subtask_binding")]).toBe("legacy_subtask");
      expect(modRes.rows[0]![modRes.headers.indexOf("option_id")]).toBe("legacy_parse_csv");
      expect(optRes.rows[0]![optRes.headers.indexOf("status")]).toBe("probation");

      // All fact and justification IDs preserved identically
      const afterFacts = await client.execute("?[id] := *facts{id} :order id");
      const afterJusts = await client.execute("?[id] := *justifications{id} :order id");
      expect(afterFacts.rows).toEqual(beforeFacts.rows);
      expect(afterJusts.rows).toEqual(beforeJusts.rows);
      expect(afterFacts.rows.flat()).toContain("fact_1b56178e-bd3a-4efb-a897-63d1a1ec2d1c");
      expect(afterJusts.rows.flat()).toContain("just_ed9169a9-bbd2-4d71-b422-1eb946462c6f");

      // R4 remains blocked; 97-record quality boundary and 7 memory-governance tools unchanged
      setMemoryClient(client);
      const r4Attempt = await registerRule({ ...r3Fixture.rule, rule_id: "R4", status: "in" });
      expect(r4Attempt.gate).toBe("blocked");
      expect(r4Attempt.reason).toContain("R4 is blocked");

      const r3Summary = summarizeR3CertificationEvidence({
        originalMatch: {
          count: r3Fixture.qualityGroups.original_match,
          internalConsistent: r3Fixture.qualityGroups.original_match,
          originalReferenceAgreement: r3Fixture.qualityGroups.original_match,
          independentExternalValidated: r3Fixture.qualityGroups.original_match,
        },
        pendingSourceReview: {
          count: r3Fixture.qualityGroups.corrected_pending_source_review,
          internalConsistent: r3Fixture.qualityGroups.corrected_pending_source_review,
          originalReferenceAgreement: 0,
          independentExternalValidated: 0,
        },
      });
      expect(r3Summary.pendingReviewCount).toBe(97);
      expect(r3Summary.r4Status).toBe("blocked");
      expect(Object.keys(OPTIONMEMORY_TOOL_CONTRACTS).sort()).toEqual([
        "memory_get",
        "memory_query",
        "memory_retract",
        "memory_set",
        "propose_option",
        "revoke",
        "settle",
      ]);

      // NEG-MIG: only procedural_candidates added, no forbidden relation, no schema 15, no duplicate ingestion
      const relationsAfter = await listBaseRelations(client);
      const added = relationsAfter.filter((r) => !relationsBefore.includes(r));
      expect(added).toEqual(["procedural_candidates"]);
      for (const rel of added) {
        expect(rel).not.toMatch(/observation|preference|shadow|profile|audit|policy/i);
      }
      for (const rel of relationsAfter) {
        if (rel === "option_event_observation") continue;
        expect(rel).not.toMatch(/observation|preference|shadow|profile|^prequential_audit|^trajectory_polic|^nl_polic/i);
      }
      const schemaFiles = (await readdir(resolve("schema"))).sort();
      expect(schemaFiles.some((f) => f.startsWith("15_"))).toBe(false);
      const afterSidecarCount = await client.execute("?[count(sidecar_event_id)] := *sidecar_event{sidecar_event_id}");
      const afterDocsCount = await client.execute("?[count(document_id)] := *memory_documents{document_id}");
      expect(afterSidecarCount.rows).toEqual(beforeSidecarCount.rows);
      expect(afterDocsCount.rows).toEqual(beforeDocsCount.rows);
    } finally {
      if (server) await server.stop();
      await rm(backupDir, { recursive: true, force: true });
    }
  }, 45_000);

  it("MIG-03: failed precheck blocks main replacement and preserves untouched backup", async () => {
    const existingBackup = await mkdtemp(resolve(".data/stage-a-mig03-backup-"));
    let server: IsolatedServer | undefined;

    try {
      const sentinelPath = resolve(existingBackup, "sentinel.txt");
      await writeFile(sentinelPath, "untouched-backup-v1", "utf8");
      const beforeStat = await stat(sentinelPath);

      server = await startIsolatedServer({ engine: "rocksdb", port: ROCKS_TEST_PORT, includeSchema14: false });
      const client = new MnesticClient({ endpoint: server.endpoint });
      await seedLegacyRocksData(client);
      // Inject binding mismatch precheck failure
      await putRows(client, "models", "model_id", MODEL_COLUMNS, [
        { ...legacyModel, option_id: "wrong_option_id" },
      ]);

      const mismatchRes = await runMigrationCli([
        "--data", server.directory!,
        "--backup", existingBackup,
        "--endpoint", server.endpoint,
        "--yes",
      ]);
      expect(mismatchRes.exitCode).not.toBe(0);
      expect(mismatchRes.json?.status).toBe("precheck_failed");
      expect(await listBaseRelations(client)).not.toContain("procedural_candidates");
      expect(await readFile(sentinelPath, "utf8")).toBe("untouched-backup-v1");
      expect((await stat(sentinelPath)).mtimeMs).toBe(beforeStat.mtimeMs);

      // Also verify production port 9070 endpoint is always rejected before touching DB
      const prodGuard = await runMigrationCli([
        "--data", server.directory!,
        "--backup", existingBackup,
        "--endpoint", "http://127.0.0.1:9070/text-query",
        "--yes",
      ]);
      expect(prodGuard.exitCode).not.toBe(0);
      expect(prodGuard.json?.status).toBe("precheck_failed");
    } finally {
      if (server) await server.stop();
      await rm(existingBackup, { recursive: true, force: true });
    }
  }, 30_000);

  it("MIG-03b: rejects identical or nested data/backup paths and production overlaps before touching disk", async () => {
    const rootDir = await mkdtemp(resolve(".data/stage-a-mig03b-"));
    const isolatedDataDir = resolve(rootDir, "data");
    const nestedBackupDir = resolve(isolatedDataDir, "nested-backup");
    const nestedDataParent = resolve(rootDir, "backup-parent");
    const nestedDataChild = resolve(nestedDataParent, "data-inside-backup");
    await mkdir(isolatedDataDir, { recursive: true });
    await mkdir(nestedBackupDir, { recursive: true });
    await mkdir(nestedDataChild, { recursive: true });

    const dataSentinel = resolve(isolatedDataDir, "data-sentinel.txt");
    const nestedBackupSentinel = resolve(nestedBackupDir, "stage-a-manifest.json");
    const parentBackupSentinel = resolve(nestedDataParent, "stage-a-manifest.json");
    await writeFile(dataSentinel, "keep-data", "utf8");
    await writeFile(nestedBackupSentinel, JSON.stringify({ snapshot: { options: { count: 1 }, models: { count: 1 }, facts: { idsHash: "x" }, justifications: { idsHash: "y" }, bindingsHash: "z", qualityCounts: {} } }), "utf8");
    await writeFile(parentBackupSentinel, JSON.stringify({ snapshot: { options: { count: 1 }, models: { count: 1 }, facts: { idsHash: "x" }, justifications: { idsHash: "y" }, bindingsHash: "z", qualityCounts: {} } }), "utf8");

    try {
      // 1. backupDir === dataDir
      const samePathMig = await runMigrationCli([
        "--data", isolatedDataDir,
        "--backup", isolatedDataDir,
        "--endpoint", `http://127.0.0.1:${MEM_TEST_PORT}/text-query`,
        "--yes",
      ]);
      expect(samePathMig.exitCode).not.toBe(0);
      expect(samePathMig.json?.status).toBe("precheck_failed");
      expect(samePathMig.json?.reason).toContain("identical");

      // 2. backupDir nested inside dataDir (migrate and offline rollback)
      const nestedBackupMig = await runMigrationCli([
        "--data", isolatedDataDir,
        "--backup", nestedBackupDir,
        "--endpoint", `http://127.0.0.1:${MEM_TEST_PORT}/text-query`,
        "--yes",
      ]);
      expect(nestedBackupMig.exitCode).not.toBe(0);
      expect(nestedBackupMig.json?.status).toBe("precheck_failed");
      expect(nestedBackupMig.json?.reason).toContain("nested inside data directory");

      const nestedBackupRollback = await runMigrationCli([
        "--data", isolatedDataDir,
        "--backup", nestedBackupDir,
        "--endpoint", `http://127.0.0.1:${MEM_TEST_PORT}/text-query`,
        "--rollback",
        "--offline",
        "--yes",
      ]);
      expect(nestedBackupRollback.exitCode).not.toBe(0);
      expect(nestedBackupRollback.json?.status).toBe("precheck_failed");
      expect(await readFile(dataSentinel, "utf8")).toBe("keep-data");
      expect(existsSync(nestedBackupSentinel)).toBe(true);

      // 3. dataDir nested inside backupDir
      const nestedDataMig = await runMigrationCli([
        "--data", nestedDataChild,
        "--backup", nestedDataParent,
        "--endpoint", `http://127.0.0.1:${MEM_TEST_PORT}/text-query`,
        "--yes",
      ]);
      expect(nestedDataMig.exitCode).not.toBe(0);
      expect(nestedDataMig.json?.status).toBe("precheck_failed");
      expect(nestedDataMig.json?.reason).toContain("nested inside backup directory");

      // 4. Reject parent directory containing .data/mnestic (or subpath inside .data/mnestic)
      const prodParentGuard = await runMigrationCli([
        "--data", resolve(".data"),
        "--backup", resolve(rootDir, "separate-backup"),
        "--endpoint", `http://127.0.0.1:${MEM_TEST_PORT}/text-query`,
        "--rollback",
        "--offline",
        "--yes",
      ]);
      expect(prodParentGuard.exitCode).not.toBe(0);
      expect(prodParentGuard.json?.status).toBe("precheck_failed");
      expect(prodParentGuard.json?.reason).toContain(".data/mnestic");

      // 5. Reject dangling symlink pointing inside dataDir and --offline without --rollback
      const danglingLink = resolve(rootDir, "dangling-backup-link");
      await symlink(
        resolve(isolatedDataDir, "future-nested-backup"),
        danglingLink,
        process.platform === "win32" ? "junction" : "dir",
      );
      const danglingGuard = await runMigrationCli([
        "--data", isolatedDataDir,
        "--backup", danglingLink,
        "--endpoint", `http://127.0.0.1:${MEM_TEST_PORT}/text-query`,
        "--yes",
      ]);
      expect(danglingGuard.exitCode).not.toBe(0);
      expect(danglingGuard.json?.status).toBe("precheck_failed");
      expect(danglingGuard.json?.reason).toContain("nested inside data directory");

      const offlineWithoutRollback = await runMigrationCli([
        "--data", isolatedDataDir,
        "--backup", resolve(rootDir, "separate-backup-2"),
        "--endpoint", `http://127.0.0.1:${MEM_TEST_PORT}/text-query`,
        "--offline",
        "--yes",
      ]);
      expect(offlineWithoutRollback.exitCode).not.toBe(0);
      expect(offlineWithoutRollback.json?.status).toBe("precheck_failed");
      expect(offlineWithoutRollback.json?.reason).toContain("--offline");
    } finally {
      await rm(rootDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("MIG-04: unknown procedural_candidates_next returns reconcile_required without deleting it", async () => {
    const backupDir = await mkdtemp(resolve(".data/stage-a-mig04-backup-"));
    const dataDir = await mkdtemp(resolve(".data/stage-a-mig04-data-"));
    await rm(backupDir, { recursive: true, force: true });
    let server: IsolatedServer | undefined;

    try {
      server = await startIsolatedServer({ engine: "mem", port: MEM_TEST_PORT, includeSchema14: false });
      const client = new MnesticClient({ endpoint: server.endpoint });
      await client.execute(":create procedural_candidates_next {id: String => junk: String}");
      await client.execute('?[id, junk] <- [["unknown_row_1", "keep_me"]] :put procedural_candidates_next {id => junk}');

      const res = await runMigrationCli([
        "--data", dataDir,
        "--backup", backupDir,
        "--endpoint", server.endpoint,
        "--yes",
      ]);
      expect(res.exitCode).not.toBe(0);
      expect(res.json?.status).toBe("reconcile_required");
      const rels = await listBaseRelations(client);
      expect(rels).toContain("procedural_candidates_next");
      expect(rels).not.toContain("procedural_candidates");
      const kept = await client.execute("?[id, junk] := *procedural_candidates_next{id, junk}");
      expect(kept.rows).toEqual([["unknown_row_1", "keep_me"]]);
    } finally {
      if (server) await server.stop();
      await rm(dataDir, { recursive: true, force: true });
      await rm(backupDir, { recursive: true, force: true });
    }
  }, 30_000);

  it("S1-01, S1-02 & candidate_kind: idempotent candidate storage, null approval/package hashes, and no execution entitlement", async () => {
    let server: IsolatedServer | undefined;

    try {
      server = await startIsolatedServer({ engine: "mem", port: MEM_TEST_PORT, includeSchema14: true });
      const client = new MnesticClient({ endpoint: server.endpoint });
      setMemoryClient(client);

      const concrete = makeSampleCandidate({
        candidate_kind: "concrete_option",
        idempotency_key: "idem_s1_concrete",
      });
      expect(validateInitialCandidateRow(concrete)).toEqual({ ok: true, errors: [] });

      const firstInsert = await insertCandidateIdempotently(client, concrete);
      expect(firstInsert.reused).toBe(false);
      expect(firstInsert.count).toBe(1);

      const secondInsert = await insertCandidateIdempotently(client, {
        ...concrete,
        updated_at: 1700000999,
      });
      expect(secondInsert.reused).toBe(true);
      expect(secondInsert.count).toBe(1);
      expect(secondInsert.updated_at).toBe(concrete.updated_at);

      // S1-02: stored candidate has approval_ref=null, package_hash=null, and cannot execute
      const stored = await client.execute(
        `?[${PROCEDURAL_CANDIDATE_COLUMNS.join(", ")}] := *procedural_candidates{${PROCEDURAL_CANDIDATE_COLUMNS.join(", ")}}, candidate_id == $id`,
        { id: concrete.candidate_id },
      );
      expect(stored.rows).toHaveLength(1);
      const row = stored.rows[0]!;
      expect(row[stored.headers.indexOf("package_hash")]).toBeNull();
      expect(row[stored.headers.indexOf("approval_ref")]).toBeNull();
      expect(row[stored.headers.indexOf("status")]).toBe("proposed");
      expect((await client.getOptionById(String(concrete.proposed_option.option_id))).rows).toHaveLength(0);

      const executor = new OptionExecutor();
      const execResult = await executor.execute({
        option_id: String(concrete.proposed_option.option_id),
        planner_event_id: "pe_test_s1_02",
        idempotency_key: "idem_exec_blocked_s1_02",
        mandate: {
          allowed_tools: [],
          allowed_effects: [],
          max_steps: 1,
          max_cost: 1,
          mode: "live",
        },
      });
      expect(execResult.gate).toBe("blocked");
      expect(execResult.reason).toContain("option not found");

      // trajectory_policy kind round-trips with full Option + Model proposal
      const nlCand = makeSampleCandidate({
        candidate_kind: "trajectory_policy",
        idempotency_key: "idem_s1_nl_policy",
      });
      expect(validateInitialCandidateRow(nlCand)).toEqual({ ok: true, errors: [] });
      const nlInsert = await insertCandidateIdempotently(client, nlCand);
      expect(nlInsert.reused).toBe(false);
      expect(nlInsert.count).toBe(2);

      // Negative checks on candidate_kind and initial invariants
      expect(validateInitialCandidateRow({
        ...nlCand,
        candidate_kind: "abstract_skill" as any,
      }).ok).toBe(false);
      expect(validateInitialCandidateRow({
        ...nlCand,
        approval_ref: "premature_approval",
      }).ok).toBe(false);
      expect(validateInitialCandidateRow({
        ...nlCand,
        package_hash: "premature_hash",
      }).ok).toBe(false);
      expect(validateInitialCandidateRow({
        ...nlCand,
        proposed_option: { ...nlCand.proposed_option, pi_type: "parse" },
      }).ok).toBe(false);
      expect(validateInitialCandidateRow({
        ...concrete,
        proposed_option: { ...concrete.proposed_option, pi_type: "natural_language" },
      }).ok).toBe(false);
      expect(validateInitialCandidateRow({
        ...concrete,
        proposed_option: { ...concrete.proposed_option, subtask_binding: "wrong_subtask" },
      }).ok).toBe(false);
    } finally {
      if (server) await server.stop();
    }
  }, 30_000);

  it("0.5.1 contracts & S8-01: POL-01/03/07, AUDIT-00, HORN-00, WHY-00, LearningRun cardinality, and held-out leakage (contract boundary only; runtime deferred to PR02-PR04)", () => {
    expect(LEARNING_CONTRACTS_SPEC_VERSION).toBe("0.5.1");

    // POL-01: immutable TrajectoryPolicyPackage + EffectPredicate + normalized hash
    const pkgBase = {
      schema_version: TRAJECTORY_POLICY_SCHEMA_VERSION,
      policy_id: "pol_nl_lineage",
      version: "0.1.0",
      condition: "incomplete markdown lineage detected",
      policy_text: "Ask user to confirm missing source_ref before projection.",
      trajectory_scope: {
        namespace: "stage-a-test",
        principal_id: null,
        task_signature: { goal: "repair incomplete markdown lineage" },
        episode_pattern: "markdown_lineage_*",
        proximity: ["ep_source_01"],
      },
      compatible_actions: [{ pi_type: "natural_language", pi_ref: "policy_nl_lineage@v1", action_type: "ask" }],
      declared_effects: ["planner_ask_only"],
      expected_effects: [{ field: "decision", op: "eq" as const, value: "ask" }],
      failure_evidence: [{ field: "direct_tool_call", op: "eq" as const, value: true }],
      source_episode_ids: ["ep_source_01"],
      parent_policy_refs: [],
    };
    const normalizedHash = computeNormalizedPolicyHash(pkgBase);
    const pkg: TrajectoryPolicyPackage = {
      ...pkgBase,
      provenance: {
        generator_ref: "extractor_v0.1",
        validator_version: "validator_v0.1",
        merge_rule_version: null,
        normalized_policy_hash: normalizedHash,
      },
    };
    expect(validateTrajectoryPolicyPackage(pkg)).toEqual({ ok: true, errors: [] });
    expect(validateTrajectoryPolicyPackage({
      ...pkg,
      policy_text: "Tampered direct tool execution",
    }).ok).toBe(false);
    expect(validateTrajectoryPolicyPackage({
      ...pkg,
      expected_effects: [null as any],
    }).ok).toBe(false);

    // POL-07: concrete_option lineage preservation
    const concrete = makeSampleCandidate({ candidate_kind: "concrete_option" });
    expect((concrete.proposed_option as any).pi_ref).toBe("markdown-note@v1");
    expect((concrete.proposed_option as any).parent_option_id).toBe("legacy_parse_csv");
    expect((concrete.proposed_option as any).parent_version).toBe("1.0");
    expect((concrete.proposed_option as any).origin_event_id).toBe("opt_evt_source_01");

    // POL-03 (contract projection boundary; unified planner_options/GATE-NL runtime in PR03A/PR04A):
    // Additive fulfillment, exact versions, scope, declared effects, and sensitive/raw-observation exclusion.
    const nlInputWithNoise = {
      ...legacyOption,
      option_id: "opt_nl_1",
      option_type: "atomic" as const,
      pi_type: "natural_language",
      pi_ref: "policy_nl_lineage@v1",
      lin_version: "0.1.0",
      raw_observation: "SECRET_RAW_OBS",
      raw_payload: "RAW_PAYLOAD_LEAK",
      secret: "token_should_strip",
      chain_of_thought: "hidden reasoning",
    };
    const nlProjection = projectPublicOptionMetadata(
      nlInputWithNoise as any,
      {
        policy_version: pkg.version,
        trajectory_scope: {
          ...pkg.trajectory_scope,
          package_ref: "pkg://policy_nl_lineage@v1",
          doc_url: "https://example.com/home/docs",
          proximity: ["ep_source_01", "/home/user/secret.txt", "D:/tmp/leak.txt"],
          raw_payload: "must_be_stripped",
          host_path: "/home/user/.secret",
        },
        declared_effects: ["planner_ask_only"],
      },
    );
    expect(nlProjection.fulfillment).toBe("natural_language");
    expect(nlProjection.option_id).toBe("opt_nl_1");
    expect(nlProjection.model_binding).toBe("legacy_model_parse_csv");
    expect(nlProjection.policy_version).toBe("0.1.0");
    expect(nlProjection.implementation_version).toBeNull();
    expect(nlProjection.lin_version).toBe("0.1.0");
    expect(nlProjection.declared_effects).toEqual(["planner_ask_only"]);
    expect(nlProjection.trajectory_scope).toEqual({
      ...pkg.trajectory_scope,
      package_ref: "pkg://policy_nl_lineage@v1",
      doc_url: "https://example.com/home/docs",
    });
    expect((nlProjection as any).raw_observation).toBeUndefined();
    expect((nlProjection as any).raw_payload).toBeUndefined();
    expect((nlProjection as any).secret).toBeUndefined();
    expect((nlProjection as any).chain_of_thought).toBeUndefined();
    expect(validatePublicOptionProjection(nlProjection)).toEqual({ ok: true, errors: [] });

    const codeProjection = projectPublicOptionMetadata(
      { ...legacyOption, option_type: "atomic" } as any,
      { implementation_version: "1.0", declared_effects: ["memory_projection_read"] },
    );
    expect(codeProjection.fulfillment).toBe("implementation");
    expect(codeProjection.implementation_version).toBe("1.0");
    expect(codeProjection.policy_version).toBeNull();
    expect(codeProjection.lin_version).toBe("1.0");
    expect(codeProjection.declared_effects).toEqual(["memory_projection_read"]);
    for (const key of Object.keys(legacyOption)) {
      expect(codeProjection).toHaveProperty(key);
    }
    expect(validatePublicOptionProjection(codeProjection)).toEqual({ ok: true, errors: [] });
    expect(validatePublicOptionProjection({
      ...nlProjection,
      fulfillment: "implementation",
    }).ok).toBe(false);
    expect(validatePublicOptionProjection({
      ...nlProjection,
      trajectory_scope: { secret: "leaked" },
    }).ok).toBe(false);
    expect(validatePublicOptionProjection({
      ...nlProjection,
      trajectory_scope: { note: "see /home/user/secret.txt" },
    }).ok).toBe(false);

    // AUDIT-00 (identity/verdict contract; runtime fan-out deferred to PR03A/PR04A AUDIT-01..10):
    const predicateHash = computePredicateHash({
      expected_effects: pkg.expected_effects,
      failure_evidence: pkg.failure_evidence,
    });
    const auditInput = {
      candidate_id: concrete.candidate_id,
      candidate_version: "1.0",
      evaluation_episode_id: "ep_heldout_gamma",
      selected_option_event_id: "opt_evt_gamma_01",
      predicate_hash: predicateHash,
    };
    const audit: PrequentialAudit = {
      audit_id: deriveAuditId(auditInput),
      verdict_key: deriveVerdictKey({
        candidate_id: concrete.candidate_id,
        candidate_version: "1.0",
        evaluation_episode_id: "ep_heldout_gamma",
      }),
      ...auditInput,
      selected_option_id: "cand_opt_code_01",
      compatibility_version: "compat-v0.1",
      evidence_mode: "real",
      status: "supporting",
      provenance_refs: ["opt_evt_gamma_01"],
    };
    expect(audit.audit_id).toBe(deriveAuditId(auditInput));
    expect(validatePrequentialAudit(audit, { source_episode_ids: ["ep_source_01"] })).toEqual({ ok: true, errors: [] });
    expect(validatePrequentialAudit(
      {
        ...audit,
        evaluation_episode_id: "ep_source_01",
        audit_id: deriveAuditId({ ...auditInput, evaluation_episode_id: "ep_source_01" }),
        verdict_key: deriveVerdictKey({
          candidate_id: concrete.candidate_id,
          candidate_version: "1.0",
          evaluation_episode_id: "ep_source_01",
        }),
      },
      { source_episode_ids: ["ep_source_01"] },
    ).ok).toBe(false);
    expect(validatePrequentialAudit(audit, {
      source_episode_ids: ["ep_source_01"],
      existing_conclusive_verdict_keys: new Set([audit.verdict_key]),
    }).ok).toBe(false);

    // HORN-00 (PR01 contract boundary only: fixed rule IDs, read-only projection, and non-transfer of authority;
    // full Cozo Mem/RocksDB query execution and dependency propagation are deferred to PR02B/PR04B HORN-01..04 & PROP-01..06):
    const noAuthorityTransfer = {
      transfers_support: false,
      grants_canonical_fact_status: false,
      expands_mandate: false,
      expands_budget: false,
      grants_execution_authority: false,
    };
    for (const fixedId of ["affected", "guidance_eligible", "option_retrievable", "contested"] as const) {
      expect(validateFixedHornRuleBoundary({ rule_id: fixedId, generated: false, rule_version: FIXED_HORN_RULES_VERSION }))
        .toEqual({ ok: true, errors: [] });
      expect(validateFixedHornConsequence({
        rule_id: fixedId,
        rule_version: FIXED_HORN_RULES_VERSION,
        generated: false,
        read_only: true,
        authority_effects: noAuthorityTransfer,
      })).toEqual({ ok: true, errors: [] });
    }
    expect(validateFixedHornRuleBoundary({ rule_id: "affected", generated: true }).ok).toBe(false);
    expect(validateFixedHornRuleBoundary({ rule_id: "R4", generated: false }).ok).toBe(false);
    expect(validateFixedHornRuleBoundary({ rule_id: "affected", unsafe_recursion: true }).ok).toBe(false);
    expect(validateFixedHornRuleBoundary({ rule_id: "affected", raw_cozoscript: "?[x] := *facts{id}" }).ok).toBe(false);
    expect(validateFixedHornConsequence({
      rule_id: "affected",
      rule_version: FIXED_HORN_RULES_VERSION,
      generated: false,
      read_only: false,
      authority_effects: noAuthorityTransfer,
    }).ok).toBe(false);
    expect(validateFixedHornConsequence({
      rule_id: "affected",
      rule_version: FIXED_HORN_RULES_VERSION,
      generated: false,
      read_only: true,
      authority_effects: { ...noAuthorityTransfer, transfers_support: true },
    }).ok).toBe(false);
    expect(validateFixedHornConsequence({
      rule_id: "option_retrievable",
      rule_version: FIXED_HORN_RULES_VERSION,
      generated: false,
      read_only: true,
      authority_effects: { ...noAuthorityTransfer, grants_execution_authority: true },
    }).ok).toBe(false);

    // WHY-00 (substantive merge-parent + generator/validator/evaluation provenance chain; runtime lineage in PR04B MERGE-01..05 & WHY-01..04):
    const whyChain: WhyProvenanceLink[] = [
      {
        kind: "source",
        ref: "ep_source_01",
        version: "1.0",
        hash: sha256Placeholder("ep_source_01"),
        metadata: {
          source_kind: "trajectory",
          evidence_mode: "sidecar",
          package_ref: "pkg://policy_nl_lineage@v1",
          doc_url: "https://example.com/home/docs",
        },
      },
      {
        kind: "merge",
        ref: "pol_nl_lineage",
        version: "0.2.0",
        hash: normalizedHash,
        parent_refs: ["pol_nl_lineage_a@0.1.0", "pol_nl_lineage_b@0.1.0"],
        metadata: {
          generator_ref: "extractor_v0.1",
          validator_version: "validator_v0.1",
          merge_rule_version: "merge_v0.1",
          source_episodes: "ep_source_01,ep_source_02",
        },
      },
      {
        kind: "audit",
        ref: audit.audit_id,
        version: "compat-v0.1",
        hash: predicateHash,
        parent_refs: [audit.verdict_key],
        metadata: { evaluation_episode_id: "ep_heldout_gamma", verdict: "supporting" },
      },
      {
        kind: "approval",
        ref: "appr_host_01",
        version: "1.0",
        hash: null,
        metadata: { mandate_ref: "mandate_01" },
      },
      {
        kind: "fulfillment",
        ref: "opt_evt_gamma_01",
        version: "1.0",
        hash: null,
        metadata: { planner_event_id: "pe_gamma_01", model_id: "cand_model_code_01" },
      },
      {
        kind: "propagation",
        ref: "affected",
        version: FIXED_HORN_RULES_VERSION,
        hash: null,
        parent_refs: ["just_ed9169a9-bbd2-4d71-b422-1eb946462c6f"],
      },
    ];
    expect(validateWhyProvenanceChain(whyChain, { require_complete_chain: true })).toEqual({ ok: true, errors: [] });
    expect(validateWhyProvenanceChain([
      { kind: "merge", ref: "pol_nl_lineage", version: "0.2.0", hash: normalizedHash, parent_refs: [], metadata: { validator_version: "v1" } },
    ]).ok).toBe(false);
    expect(validateWhyProvenanceChain([
      { kind: "merge", ref: "pol_nl_lineage", version: "0.2.0", hash: normalizedHash, parent_refs: ["/home/user/pol_a.json"], metadata: { validator_version: "v1" } },
    ]).ok).toBe(false);
    expect(validateWhyProvenanceChain([
      { kind: "source", ref: "/home/user/secret.txt", version: null, hash: null },
    ]).ok).toBe(false);
    expect(validateWhyProvenanceChain([
      { kind: "source", ref: "D:/tmp/secret.txt", version: null, hash: null },
    ]).ok).toBe(false);
    expect(validateWhyProvenanceChain([
      { kind: "source", ref: "file:///home/user/secret.txt", version: null, hash: null },
    ]).ok).toBe(false);
    expect(validateWhyProvenanceChain([
      { kind: "source", ref: "ep_01", version: null, hash: null, metadata: { raw_payload: "secret" } },
    ]).ok).toBe(false);
    expect(validateWhyProvenanceChain([null as any]).ok).toBe(false);

    // S8-01 & ADR 0.5.1 Section 6.2: LearningRun cardinality, embedded audits, distinct modes, release gate, and held-out leakage
    const expectedTransition: StateTransition = {
      pre_state_ref: "state_pre_gamma_01",
      anticipated_post_state: { status: "repaired" },
      actual_post_state: null,
      postconditions: ["lineage_complete"],
      invariants: ["r4_blocked"],
      critique_ref: null,
      drift_ref: null,
    };
    const observedTransition: StateTransition = {
      pre_state_ref: "state_pre_gamma_01",
      anticipated_post_state: { status: "repaired" },
      actual_post_state: { status: "repaired" },
      postconditions: ["lineage_complete"],
      invariants: ["r4_blocked"],
      critique_ref: null,
      drift_ref: null,
    };
    const validReleaseRun: LearningRun = {
      learning_run_id: "lrun_01",
      candidate_id: concrete.candidate_id,
      candidate_version: "1.0",
      evaluation_episode_id: "ep_heldout_gamma",
      candidate: {
        candidate_kind: "concrete_option",
        subtask: concrete.proposed_subtask as any,
        option: concrete.proposed_option as any,
        model: concrete.proposed_model as any,
        premise_ids: [],
        package_ref: "pkg://markdown-note@v1",
        approval_ref: "appr_host_01",
      },
      baseline_id: "stage-a-baseline",
      learning_evidence_mode: "sidecar",
      evaluation_evidence_mode: "real",
      learning_evidence_refs: ["ep_alpha", "ep_beta"],
      held_out_evidence_refs: ["ep_heldout_gamma", "ep_heldout_delta"],
      audits: [audit],
      expected_transition: expectedTransition,
      observed_transition: observedTransition,
      outcome: { status: "success", independent_evidence_ref: "opt_evt_gamma_01", generator_score: null },
    };
    expect(validateLearningRunIndependence(validReleaseRun, { source_episode_ids: ["ep_source_01"] }))
      .toEqual({ ok: true, errors: [] });
    expect(validateLearningRunForRelease(validReleaseRun, { source_episode_ids: ["ep_source_01"] }))
      .toEqual({ ok: true, errors: [] });

    // Negative: held-out leakage, evaluation episode in learning refs, and non-null generator_score
    expect(validateLearningRunIndependence({
      ...validReleaseRun,
      held_out_evidence_refs: ["ep_alpha"],
    }).ok).toBe(false);
    expect(validateLearningRunIndependence({
      ...validReleaseRun,
      learning_evidence_refs: ["ep_alpha", "ep_heldout_gamma"],
    }).ok).toBe(false);
    expect(validateLearningRunIndependence({
      ...validReleaseRun,
      outcome: { ...validReleaseRun.outcome, independent_evidence_ref: "ep_alpha" },
    }).ok).toBe(false);
    expect(validateLearningRunIndependence({
      ...validReleaseRun,
      outcome: { ...validReleaseRun.outcome, independent_evidence_ref: "ep_source_01" },
    }, { source_episode_ids: ["ep_source_01"] }).ok).toBe(false);
    expect(validateLearningRunIndependence({
      ...validReleaseRun,
      outcome: { ...validReleaseRun.outcome, generator_score: 0.9 as any },
    }).ok).toBe(false);

    // Negative: embedded audit candidate_id / version / episode / mode mismatch & cross-run duplicate conclusive verdict
    expect(validateLearningRunIndependence({
      ...validReleaseRun,
      audits: [null as any],
    }).ok).toBe(false);
    expect(validateLearningRunIndependence({
      ...validReleaseRun,
      audits: [{ ...audit, candidate_id: "cand_other" }],
    }).ok).toBe(false);
    expect(validateLearningRunIndependence({
      ...validReleaseRun,
      audits: [{ ...audit, candidate_version: "2.0" }],
    }).ok).toBe(false);
    expect(validateLearningRunIndependence({
      ...validReleaseRun,
      audits: [{ ...audit, evaluation_episode_id: "ep_other" }],
    }).ok).toBe(false);
    expect(validateLearningRunIndependence({
      ...validReleaseRun,
      audits: [{ ...audit, evidence_mode: "sidecar" }],
    }).ok).toBe(false);
    expect(validateLearningRunIndependence(validReleaseRun, {
      existing_conclusive_verdict_keys: new Set([audit.verdict_key]),
    }).ok).toBe(false);

    // Negative: duplicate conclusive verdict per verdict_key within LearningRun.audits
    const secondEventInput = { ...auditInput, selected_option_event_id: "opt_evt_gamma_02" };
    const secondConclusiveAudit: PrequentialAudit = {
      ...audit,
      audit_id: deriveAuditId(secondEventInput),
      selected_option_event_id: "opt_evt_gamma_02",
      status: "contradictory",
    };
    expect(validateLearningRunIndependence({
      ...validReleaseRun,
      audits: [audit, secondConclusiveAudit],
    }).ok).toBe(false);

    // Negative: mixed modes within learning or evaluation evidence sets
    expect(validateLearningRunIndependence(validReleaseRun, {
      learning_envelope_modes: ["sidecar", "real"],
    }).ok).toBe(false);
    expect(validateLearningRunIndependence(validReleaseRun, {
      evaluation_envelope_modes: ["real", "sidecar"],
    }).ok).toBe(false);

    // Negative: non-real evaluation can pass non-release checks (if audits match mode), but MUST fail release gate
    const sidecarEvalRun: LearningRun = {
      ...validReleaseRun,
      evaluation_evidence_mode: "sidecar",
      audits: [{ ...audit, evidence_mode: "sidecar" }],
    };
    expect(validateLearningRunIndependence(sidecarEvalRun)).toEqual({ ok: true, errors: [] });
    expect(validateLearningRunForRelease(sidecarEvalRun).ok).toBe(false);

    // Negative: release requires approval_ref, valid StateTransition post-state & matching pre_state_ref, and exact procedure execution
    expect(validateLearningRunForRelease({
      ...validReleaseRun,
      candidate: { ...validReleaseRun.candidate, approval_ref: null },
    }).ok).toBe(false);
    expect(validateLearningRunForRelease({
      ...validReleaseRun,
      observed_transition: { ...observedTransition, actual_post_state: null },
    }).ok).toBe(false);
    expect(validateLearningRunForRelease({
      ...validReleaseRun,
      observed_transition: { ...observedTransition, pre_state_ref: "state_pre_other" },
    }).ok).toBe(false);
    expect(validateLearningRunForRelease({
      ...validReleaseRun,
      audits: [{ ...audit, selected_option_id: "legacy_parse_csv" }],
    }).ok).toBe(false);

    // Positive & Negative: trajectory_policy candidate through LearningRun release validation
    const nlCandForRun = makeSampleCandidate({ candidate_kind: "trajectory_policy", idempotency_key: "idem_nl_run" });
    const nlAuditInput = {
      candidate_id: nlCandForRun.candidate_id,
      candidate_version: "0.1.0",
      evaluation_episode_id: "ep_nl_heldout_gamma",
      selected_option_event_id: "opt_evt_nl_gamma_01",
      predicate_hash: predicateHash,
    };
    const nlAudit: PrequentialAudit = {
      audit_id: deriveAuditId(nlAuditInput),
      verdict_key: deriveVerdictKey({
        candidate_id: nlCandForRun.candidate_id,
        candidate_version: "0.1.0",
        evaluation_episode_id: "ep_nl_heldout_gamma",
      }),
      ...nlAuditInput,
      selected_option_id: "cand_opt_nl_01",
      compatibility_version: "compat-v0.1",
      evidence_mode: "real",
      status: "supporting",
      provenance_refs: ["opt_evt_nl_gamma_01"],
    };
    const validNlReleaseRun: LearningRun = {
      ...validReleaseRun,
      learning_run_id: "lrun_nl_01",
      candidate_id: nlCandForRun.candidate_id,
      candidate_version: "0.1.0",
      evaluation_episode_id: "ep_nl_heldout_gamma",
      candidate: {
        candidate_kind: "trajectory_policy",
        subtask: nlCandForRun.proposed_subtask as any,
        option: nlCandForRun.proposed_option as any,
        model: nlCandForRun.proposed_model as any,
        premise_ids: [],
        package_ref: nlCandForRun.package_ref,
        approval_ref: "appr_host_nl_01",
      },
      held_out_evidence_refs: ["ep_nl_heldout_gamma"],
      audits: [nlAudit],
      outcome: { status: "success", independent_evidence_ref: "opt_evt_nl_gamma_01", generator_score: null },
    };
    expect(validateLearningRunForRelease(validNlReleaseRun, { source_episode_ids: ["ep_source_01"] }))
      .toEqual({ ok: true, errors: [] });
    expect(validateLearningRunForRelease({
      ...validNlReleaseRun,
      candidate: { ...validNlReleaseRun.candidate, candidate_kind: "concrete_option" },
    }).ok).toBe(false);

    // Negative: source episode excluded at LearningRun level
    expect(validateLearningRunIndependence(validReleaseRun, {
      source_episode_ids: ["ep_heldout_gamma"],
    }).ok).toBe(false);
  });
});

function sha256Placeholder(label: string): string {
  return `sha256_${label}`;
}
