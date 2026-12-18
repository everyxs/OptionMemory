/**
 * Stage A reversible schema 14 migration CLI.
 *
 * Operational limitations:
 * - This CLI cannot infer from arguments alone whether --endpoint actually serves --data;
 *   operators must verify they reference the same isolated instance.
 * - Backup/restore uses a filesystem copy without RocksDB checkpointing or write quiescing.
 *   Guarantees apply strictly to controlled, quiescent, isolated migrations, not production
 *   online hot backups under concurrent writes or RocksDB compaction.
 */
const { createHash } = require("node:crypto");
const { existsSync, lstatSync, readlinkSync, realpathSync, statSync } = require("node:fs");
const { cp, mkdir, readdir, readFile, rm, writeFile } = require("node:fs/promises");
const { basename, dirname, isAbsolute, relative, resolve } = require("node:path");
const { MnesticClient } = require("../dist/memory/mnesticClient.js");
const {
  FORBIDDEN_STAGE_A_RELATION_PATTERNS,
  PROCEDURAL_CANDIDATE_SCHEMA_SPEC,
} = require("../dist/runtime/learning-contracts.js");

const ENDPOINT_DATA_RELATION_WARNING =
  "CLI cannot verify from arguments alone that --endpoint serves --data; verify both target the same isolated instance.";
const QUIESCENT_BACKUP_LIMITATION_WARNING =
  "Backup/rollback uses filesystem copy and applies only to controlled, quiescent, isolated migrations (not production online hot backups).";

const args = process.argv.slice(2);
const argValue = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};

const dataDir = argValue("--data");
const backupDir = argValue("--backup");
const endpoint = argValue("--endpoint");
const rollback = args.includes("--rollback");
const offline = args.includes("--offline");
const keepNext = args.includes("--keep-next");
const confirmed = args.includes("--yes");

const MANIFEST_FILENAME = "stage-a-manifest.json";

class MigrationError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function fail(status, reason, extra = {}) {
  throw new MigrationError(status, reason, extra);
}

function sha256(value) {
  return createHash("sha256").update(JSON.stringify(value), "utf8").digest("hex");
}

function rowsToObjects(result) {
  return result.rows.map((row) =>
    Object.fromEntries(result.headers.map((header, index) => [header, row[index]])),
  );
}

function canonicalizePath(targetPath, seen = new Set()) {
  const abs = resolve(targetPath);
  if (seen.has(abs)) {
    fail("precheck_failed", `cyclic symlink encountered while resolving path: ${targetPath}`);
  }
  let lstat = null;
  try {
    lstat = lstatSync(abs);
  } catch {
    lstat = null;
  }
  if (lstat && lstat.isSymbolicLink()) {
    const nextSeen = new Set(seen);
    nextSeen.add(abs);
    const linkTarget = readlinkSync(abs);
    const resolvedTarget = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(abs), linkTarget);
    return canonicalizePath(resolvedTarget, nextSeen);
  }
  if (existsSync(abs)) {
    return realpathSync(abs);
  }
  const parent = dirname(abs);
  if (parent !== abs) {
    return resolve(canonicalizePath(parent, seen), basename(abs));
  }
  return abs;
}

function isEqualOrSubpath(parentPath, childPath) {
  const rel = relative(parentPath, childPath);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel.split(/[\\/]/)[0] !== "..";
}

function assertDisjointPaths(dataPath, backupPath, label) {
  if (dataPath === backupPath) {
    fail("precheck_failed", `backup directory cannot be identical to data directory (${label}): ${dataPath}`);
  }
  if (isEqualOrSubpath(dataPath, backupPath)) {
    fail(
      "precheck_failed",
      `backup directory cannot be nested inside data directory (${label}): backup=${backupPath}, data=${dataPath}`,
    );
  }
  if (isEqualOrSubpath(backupPath, dataPath)) {
    fail(
      "precheck_failed",
      `data directory cannot be nested inside backup directory (${label}): data=${dataPath}, backup=${backupPath}`,
    );
  }
}

function assertNotOverlappingProduction(targetPath, prodPath, role, label) {
  if (isEqualOrSubpath(prodPath, targetPath) || isEqualOrSubpath(targetPath, prodPath)) {
    fail(
      "precheck_failed",
      `refusing Stage A migration: ${role} directory overlaps production .data/mnestic (${label}): ${targetPath}`,
    );
  }
}

function validateArgsAndGuardrails() {
  if (!dataDir || !backupDir || !endpoint || !confirmed) {
    fail(
      "precheck_failed",
      "Usage: node scripts/migrate_stage_a_candidates.ts --data <dir> --backup <dir> --endpoint <url> [--rollback [--offline]] [--keep-next] --yes",
    );
  }
  if (offline && !rollback) {
    fail("precheck_failed", "--offline can only be used with --rollback");
  }
  let parsed;
  try {
    parsed = new URL(endpoint);
  } catch {
    fail("precheck_failed", `invalid --endpoint URL: ${endpoint}`);
  }
  const loopbackHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  if (!loopbackHosts.has(parsed.hostname)) {
    fail("precheck_failed", `endpoint host must be loopback, got: ${parsed.hostname}`);
  }
  const effectivePort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  if (effectivePort === "9070") {
    fail("precheck_failed", "refusing to run Stage A migration against production port 9070");
  }
  const resolvedData = resolve(dataDir);
  const resolvedProd = resolve(".data/mnestic");
  const resolvedBackup = resolve(backupDir);
  if (!existsSync(resolvedData)) {
    fail("precheck_failed", `data directory does not exist: ${dataDir}`);
  }
  if (!statSync(resolvedData).isDirectory()) {
    fail("precheck_failed", `data path is not a directory: ${dataDir}`);
  }
  if (existsSync(resolvedBackup) && !statSync(resolvedBackup).isDirectory()) {
    fail("precheck_failed", `backup path is not a directory: ${backupDir}`);
  }

  assertNotOverlappingProduction(resolvedData, resolvedProd, "data", "resolved");
  assertNotOverlappingProduction(resolvedBackup, resolvedProd, "backup", "resolved");
  assertDisjointPaths(resolvedData, resolvedBackup, "resolved");

  const canonicalData = canonicalizePath(dataDir);
  const canonicalProd = canonicalizePath(".data/mnestic");
  const canonicalBackup = canonicalizePath(backupDir);
  assertNotOverlappingProduction(canonicalData, canonicalProd, "data", "canonical");
  assertNotOverlappingProduction(canonicalBackup, canonicalProd, "backup", "canonical");
  assertDisjointPaths(canonicalData, canonicalBackup, "canonical");
}

function operationalWarnings() {
  return [ENDPOINT_DATA_RELATION_WARNING, QUIESCENT_BACKUP_LIMITATION_WARNING];
}

function emitOperationalWarnings() {
  for (const warning of operationalWarnings()) {
    process.stderr.write(`[stage-a-migration] WARNING: ${warning}\n`);
  }
}

async function listBaseRelations(client) {
  const result = await client.execute("::relations");
  const nameIdx = result.headers.indexOf("name");
  const levelIdx = result.headers.indexOf("access_level");
  return result.rows
    .filter((row) => (levelIdx >= 0 ? row[levelIdx] !== "index" : !String(row[nameIdx]).includes(":")))
    .map((row) => String(row[nameIdx]))
    .sort();
}

async function getColumns(client, relation) {
  const res = await client.execute(`::columns ${relation}`);
  const colIdx = res.headers.indexOf("column");
  const keyIdx = res.headers.indexOf("is_key");
  const typeIdx = res.headers.indexOf("type");
  const idxIdx = res.headers.indexOf("index");
  return res.rows
    .map((row) => ({
      name: String(row[colIdx]),
      isKey: Boolean(row[keyIdx]),
      type: String(row[typeIdx]),
      ordinal: idxIdx >= 0 ? Number(row[idxIdx]) : 0,
    }))
    .sort((a, b) => a.ordinal - b.ordinal);
}

async function getIndices(client, relation) {
  const res = await client.execute(`::indices ${relation}`);
  const nameIdx = res.headers.indexOf("name");
  return res.rows.map((row) => String(row[nameIdx])).sort();
}

async function countRows(client, relation, keyCol) {
  const res = await client.execute(`?[count(${keyCol})] := *${relation}{${keyCol}}`);
  return Number(res.rows[0][0]);
}

function matchesSchemaSpec(columns, indices, spec) {
  if (columns.length !== spec.columns.length) return false;
  for (let i = 0; i < spec.columns.length; i++) {
    const actual = columns[i];
    const expected = spec.columns[i];
    if (
      actual.name !== expected.name ||
      actual.type !== expected.type ||
      actual.isKey !== expected.isKey
    ) {
      return false;
    }
  }
  const expectedIndices = spec.indexes.map((idx) => idx.name).sort();
  if (indices.length !== expectedIndices.length) return false;
  return expectedIndices.every((name, idx) => indices[idx] === name);
}

async function createRelationFromSpec(client, relationName, spec) {
  const keyCols = spec.columns.filter((c) => c.isKey);
  const valCols = spec.columns.filter((c) => !c.isKey);
  const keyDef = keyCols.map((c) => `${c.name}: ${c.type}`).join(", ");
  const valDef = valCols.map((c) => `${c.name}: ${c.type}`).join(", ");
  await client.execute(`:create ${relationName} {${keyDef} => ${valDef}}`);
  for (const idx of spec.indexes) {
    await client.execute(`::index create ${relationName}:${idx.name} {${idx.columns.join(", ")}}`);
  }
}

async function dropRelationWithIndices(client, relationName) {
  const indices = await getIndices(client, relationName);
  for (const idxName of indices) {
    await client.execute(`::index drop ${relationName}:${idxName}`);
  }
  await client.execute(`::remove ${relationName}`);
}

async function captureInvariantSnapshot(client) {
  const relations = await listBaseRelations(client);
  const idSnapshot = async (table, keyCol) => {
    if (!relations.includes(table)) return { count: 0, idsHash: sha256([]) };
    const res = await client.execute(`?[${keyCol}] := *${table}{${keyCol}} :order ${keyCol}`);
    const ids = res.rows.map((r) => String(r[0]));
    return { count: ids.length, idsHash: sha256(ids) };
  };

  const [facts, justifications, rules, subtasks, options, models, sidecar, memoryDocs] = await Promise.all([
    idSnapshot("facts", "id"),
    idSnapshot("justifications", "id"),
    idSnapshot("rules", "rule_id"),
    idSnapshot("subtasks", "subtask_id"),
    idSnapshot("options", "option_id"),
    idSnapshot("models", "model_id"),
    idSnapshot("sidecar_event", "sidecar_event_id"),
    idSnapshot("memory_documents", "document_id"),
  ]);

  const optBindingsRes = await client.execute(
    "?[option_id, model_binding, subtask_binding, status] := *options{option_id, model_binding, subtask_binding, status} :order option_id",
  );
  const modBindingsRes = await client.execute(
    "?[model_id, option_id, status] := *models{model_id, option_id, status} :order model_id",
  );
  const bindingsHash = sha256({
    options: optBindingsRes.rows,
    models: modBindingsRes.rows,
  });

  const r4RuleRes = await client.execute(
    '?[rule_id, status] := *rules{rule_id, status}, rule_id == "R4"',
  );
  const deltaFactsRes = await client.execute(
    '?[count(id)] := *facts{id, predicate}, predicate == "delta"',
  );
  const r4State = {
    ruleRows: r4RuleRes.rows,
    deltaFactCount: Number(deltaFactsRes.rows[0][0]),
  };

  const rqRes = await client.execute(
    '?[id, args] := *facts{id, predicate, args}, predicate == "reference_quality" :order id',
  );
  const qualityCounts = {};
  for (const row of rqRes.rows) {
    const argsList = Array.isArray(row[1]) ? row[1] : [];
    const group = typeof argsList[2] === "string" ? argsList[2] : "unknown";
    qualityCounts[group] = (qualityCounts[group] || 0) + 1;
  }

  return {
    relations,
    facts,
    justifications,
    rules,
    subtasks,
    options,
    models,
    sidecar,
    memoryDocs,
    bindingsHash,
    r4State,
    qualityCounts,
  };
}

function assertInvariantsMatch(before, after, contextLabel) {
  const checks = [
    ["facts", before.facts, after.facts],
    ["justifications", before.justifications, after.justifications],
    ["rules", before.rules, after.rules],
    ["subtasks", before.subtasks, after.subtasks],
    ["options", before.options, after.options],
    ["models", before.models, after.models],
    ["sidecar", before.sidecar, after.sidecar],
    ["memoryDocs", before.memoryDocs, after.memoryDocs],
    ["bindingsHash", before.bindingsHash, after.bindingsHash],
    ["r4State", before.r4State, after.r4State],
    ["qualityCounts", before.qualityCounts, after.qualityCounts],
  ];
  for (const [name, a, b] of checks) {
    if (JSON.stringify(a) !== JSON.stringify(b)) {
      fail("reconcile_required", `${contextLabel}: historical invariant mismatch in ${name}`);
    }
  }
}

async function runOnlinePrecheck(client) {
  let relations;
  try {
    relations = await listBaseRelations(client);
  } catch (error) {
    fail("precheck_failed", `endpoint unreachable (${endpoint}): ${error.message}`);
  }
  const requiredBase = ["facts", "rules", "justifications", "subtasks", "options", "models"];
  for (const req of requiredBase) {
    if (!relations.includes(req)) {
      fail("precheck_failed", `missing required base relation: ${req}`);
    }
  }
  for (const rel of relations) {
    if (FORBIDDEN_STAGE_A_RELATION_PATTERNS.some((pattern) => pattern.test(rel))) {
      fail("precheck_failed", `forbidden Stage A relation already exists: ${rel}`);
    }
  }

  const optionsRes = await client.execute(
    "?[option_id, model_binding] := *options{option_id, model_binding}",
  );
  const modelsRes = await client.execute(
    "?[model_id, option_id] := *models{model_id, option_id}",
  );
  const optionMap = new Map(optionsRes.rows.map((r) => [String(r[0]), String(r[1])]));
  const modelMap = new Map(modelsRes.rows.map((r) => [String(r[0]), String(r[1])]));
  for (const [optId, modId] of optionMap.entries()) {
    const linkedOpt = modelMap.get(modId);
    if (!linkedOpt || linkedOpt !== optId) {
      fail("precheck_failed", `option/model binding mismatch for option=${optId}, model=${modId}`);
    }
  }
  for (const [modId, optId] of modelMap.entries()) {
    const linkedMod = optionMap.get(optId);
    if (!linkedMod || linkedMod !== modId) {
      fail("precheck_failed", `model/option binding mismatch for model=${modId}, option=${optId}`);
    }
  }
  return relations;
}

async function ensureBackupAndManifest(beforeSnapshot) {
  const resolvedData = resolve(dataDir);
  const resolvedBackup = resolve(backupDir);
  const manifestPath = resolve(resolvedBackup, MANIFEST_FILENAME);

  if (!existsSync(resolvedBackup)) {
    await cp(resolvedData, resolvedBackup, {
      recursive: true,
      filter: (source) => !source.replace(/\\/g, "/").endsWith("/LOCK"),
    });
    const manifest = {
      spec_version: PROCEDURAL_CANDIDATE_SCHEMA_SPEC.specVersion,
      created_at: new Date().toISOString(),
      snapshot: beforeSnapshot,
    };
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
    return manifest;
  }

  if (!existsSync(manifestPath)) {
    fail(
      "reconcile_required",
      `existing backup directory lacks ${MANIFEST_FILENAME}; refusing to overwrite backup`,
      { backupDir },
    );
  }
  try {
    const parsed = JSON.parse(await readFile(manifestPath, "utf8"));
    if (!parsed || !parsed.snapshot) throw new Error("missing snapshot");
    return parsed;
  } catch {
    fail("reconcile_required", `invalid ${MANIFEST_FILENAME} in existing backup directory`, { backupDir });
  }
}

async function handleOfflineRollback() {
  const resolvedData = resolve(dataDir);
  const resolvedBackup = resolve(backupDir);
  const manifestPath = resolve(resolvedBackup, MANIFEST_FILENAME);
  if (!existsSync(resolvedBackup) || !existsSync(manifestPath)) {
    fail("reconcile_required", "cannot restore offline without existing backup and stage-a-manifest.json", { backupDir });
  }
  let manifest;
  try {
    manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (!manifest?.snapshot) throw new Error("missing snapshot");
  } catch {
    fail("reconcile_required", `corrupt ${MANIFEST_FILENAME} in backup`, { backupDir });
  }

  const entries = await readdir(resolvedData);
  for (const entry of entries) {
    await rm(resolve(resolvedData, entry), { recursive: true, force: true });
  }
  await cp(resolvedBackup, resolvedData, {
    recursive: true,
    filter: (source) => {
      const normalized = source.replace(/\\/g, "/");
      return !normalized.endsWith("/LOCK") && !normalized.endsWith(`/${MANIFEST_FILENAME}`);
    },
  });

  console.log(JSON.stringify({
    status: "rolled_back",
    reused: false,
    rollbackStatus: "restored_from_backup",
    optionCount: manifest.snapshot.options.count,
    modelCount: manifest.snapshot.models.count,
    candidateCount: 0,
    backupDir,
    invariants: {
      factsHash: manifest.snapshot.facts.idsHash,
      justificationsHash: manifest.snapshot.justifications.idsHash,
      bindingsHash: manifest.snapshot.bindingsHash,
      qualityCounts: manifest.snapshot.qualityCounts,
    },
    warnings: operationalWarnings(),
  }, null, 2));
}

async function handleOnlineRollback(client) {
  const resolvedBackup = resolve(backupDir);
  const manifestPath = resolve(resolvedBackup, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    fail("reconcile_required", `backup manifest missing at ${manifestPath}`, { backupDir });
  }
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const relations = await runOnlinePrecheck(client);
  const targetName = PROCEDURAL_CANDIDATE_SCHEMA_SPEC.relation;
  const nextName = `${targetName}_next`;

  if (relations.includes(nextName)) {
    const nextCols = await getColumns(client, nextName);
    const nextIdxs = await getIndices(client, nextName);
    if (!matchesSchemaSpec(nextCols, nextIdxs, PROCEDURAL_CANDIDATE_SCHEMA_SPEC)) {
      fail("reconcile_required", `unknown ${nextName} exists during rollback`, { backupDir });
    }
    const nextCount = await countRows(client, nextName, "candidate_id");
    if (nextCount > 0) {
      fail("reconcile_required", `${nextName} is non-empty during rollback`, { backupDir, nextCount });
    }
    await dropRelationWithIndices(client, nextName);
  }

  let rollbackStatus = "noop";
  if (relations.includes(targetName)) {
    const count = await countRows(client, targetName, "candidate_id");
    if (count > 0) {
      fail(
        "reconcile_required",
        `cannot drop non-empty ${targetName} online (${count} rows); reconcile or use --rollback --offline`,
        { backupDir, candidateCount: count },
      );
    }
    await dropRelationWithIndices(client, targetName);
    rollbackStatus = "rolled_back";
  }

  const afterSnapshot = await captureInvariantSnapshot(client);
  assertInvariantsMatch(manifest.snapshot, afterSnapshot, "rollback");

  console.log(JSON.stringify({
    status: "rolled_back",
    reused: false,
    rollbackStatus,
    optionCount: afterSnapshot.options.count,
    modelCount: afterSnapshot.models.count,
    candidateCount: 0,
    backupDir,
    invariants: {
      factsHash: afterSnapshot.facts.idsHash,
      justificationsHash: afterSnapshot.justifications.idsHash,
      bindingsHash: afterSnapshot.bindingsHash,
      qualityCounts: afterSnapshot.qualityCounts,
    },
    warnings: operationalWarnings(),
  }, null, 2));
}

async function migrateLegacyProceduralCandidates(client, targetName, nextName, spec) {
  const existingCols = await getColumns(client, targetName);
  const keyName = spec.columns.find((c) => c.isKey).name;
  const specColMap = new Map(spec.columns.map((c) => [c.name, c]));

  for (const col of existingCols) {
    const expected = specColMap.get(col.name);
    if (!expected || expected.type !== col.type || expected.isKey !== col.isKey) {
      fail("reconcile_required", `incompatible existing ${targetName} column: ${col.name}`);
    }
  }
  const existingColNames = existingCols.map((c) => c.name);
  const oldCount = await countRows(client, targetName, keyName);
  const missingCols = spec.columns.filter((c) => !existingColNames.includes(c.name));
  if (oldCount > 0 && missingCols.some((c) => !c.nullable)) {
    fail("reconcile_required", `cannot backfill non-nullable columns into non-empty ${targetName}`);
  }

  const oldRes = await client.execute(
    `?[${existingColNames.join(", ")}] := *${targetName}{${existingColNames.join(", ")}} :order ${keyName}`,
  );
  const oldRows = rowsToObjects(oldRes);
  const oldIds = oldRows.map((r) => String(r[keyName]));

  if (!(await listBaseRelations(client)).includes(nextName)) {
    await createRelationFromSpec(client, nextName, spec);
  }
  const allCols = spec.columns.map((c) => c.name);
  const valueCols = spec.columns.filter((c) => !c.isKey).map((c) => c.name);
  if (oldRows.length > 0) {
    const stagedRows = oldRows.map((row) =>
      allCols.map((colName) => (colName in row ? row[colName] : null)),
    );
    await client.execute(
      `?[${allCols.join(", ")}] <- $rows :put ${nextName} {${keyName} => ${valueCols.join(", ")}}`,
      { rows: stagedRows },
    );
  }
  const stagedCount = await countRows(client, nextName, keyName);
  if (stagedCount !== oldCount) {
    fail("reconcile_required", `staged count mismatch in ${nextName}: expected ${oldCount}, got ${stagedCount}`);
  }

  await dropRelationWithIndices(client, targetName);
  await createRelationFromSpec(client, targetName, spec);
  if (oldRows.length > 0) {
    const readStaged = await client.execute(
      `?[${allCols.join(", ")}] := *${nextName}{${allCols.join(", ")}} :order ${keyName}`,
    );
    await client.execute(
      `?[${allCols.join(", ")}] <- $rows :put ${targetName} {${keyName} => ${valueCols.join(", ")}}`,
      { rows: readStaged.rows },
    );
  }
  const newIdsRes = await client.execute(`?[${keyName}] := *${targetName}{${keyName}} :order ${keyName}`);
  const newIds = newIdsRes.rows.map((r) => String(r[0]));
  if (JSON.stringify(newIds) !== JSON.stringify(oldIds)) {
    fail("reconcile_required", `candidate IDs changed during legacy ${targetName} replacement`);
  }
  if (!keepNext) {
    await dropRelationWithIndices(client, nextName);
  }
}

async function main() {
  validateArgsAndGuardrails();
  emitOperationalWarnings();
  if (rollback && offline) {
    await handleOfflineRollback();
    return;
  }

  const client = new MnesticClient({ endpoint, timeoutMs: 30_000 });
  if (rollback) {
    await handleOnlineRollback(client);
    return;
  }

  const relationsBefore = await runOnlinePrecheck(client);
  const beforeSnapshot = await captureInvariantSnapshot(client);
  const manifest = await ensureBackupAndManifest(beforeSnapshot);
  assertInvariantsMatch(manifest.snapshot, beforeSnapshot, "pre-migrate");

  const spec = PROCEDURAL_CANDIDATE_SCHEMA_SPEC;
  const targetName = spec.relation;
  const nextName = `${targetName}_next`;

  if (relationsBefore.includes(nextName)) {
    const nextCols = await getColumns(client, nextName);
    const nextIdxs = await getIndices(client, nextName);
    if (!matchesSchemaSpec(nextCols, nextIdxs, spec)) {
      fail("reconcile_required", `unknown ${nextName} relation exists; refusing silent deletion`, { backupDir });
    }
  }

  let reused = false;
  if (relationsBefore.includes(targetName)) {
    const curCols = await getColumns(client, targetName);
    const curIdxs = await getIndices(client, targetName);
    if (matchesSchemaSpec(curCols, curIdxs, spec)) {
      reused = true;
    } else {
      await migrateLegacyProceduralCandidates(client, targetName, nextName, spec);
    }
  } else {
    await createRelationFromSpec(client, targetName, spec);
    if (keepNext && !relationsBefore.includes(nextName)) {
      await createRelationFromSpec(client, nextName, spec);
    }
  }

  // Verify schema, indexes, forbidden relations, and historical invariants
  const verifiedCols = await getColumns(client, targetName);
  const verifiedIdxs = await getIndices(client, targetName);
  if (!matchesSchemaSpec(verifiedCols, verifiedIdxs, spec)) {
    fail("reconcile_required", `${targetName} schema/index verification failed after migration`, { backupDir });
  }

  const afterSnapshot = await captureInvariantSnapshot(client);
  assertInvariantsMatch(beforeSnapshot, afterSnapshot, "post-migrate");

  const relationsAdded = afterSnapshot.relations.filter((r) => !relationsBefore.includes(r));
  for (const rel of afterSnapshot.relations) {
    if (FORBIDDEN_STAGE_A_RELATION_PATTERNS.some((pattern) => pattern.test(rel))) {
      fail("reconcile_required", `forbidden relation detected after migration: ${rel}`, { backupDir });
    }
  }
  const candidateCount = await countRows(client, targetName, "candidate_id");

  console.log(JSON.stringify({
    status: "migrated",
    reused,
    optionCount: afterSnapshot.options.count,
    modelCount: afterSnapshot.models.count,
    candidateCount,
    backupDir,
    relationsAdded,
    invariants: {
      factsHash: afterSnapshot.facts.idsHash,
      justificationsHash: afterSnapshot.justifications.idsHash,
      bindingsHash: afterSnapshot.bindingsHash,
      qualityCounts: afterSnapshot.qualityCounts,
    },
    warnings: operationalWarnings(),
  }, null, 2));
}

main().catch((error) => {
  if (error instanceof MigrationError) {
    console.log(JSON.stringify({
      status: error.status,
      reason: error.message,
      ...error.extra,
    }, null, 2));
  } else {
    console.log(JSON.stringify({
      status: "reconcile_required",
      reason: error?.message ?? String(error),
    }, null, 2));
  }
  process.exit(1);
});
