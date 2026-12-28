---
lang: zh-CN
canonical: docs/stage-a-contracts.md
translation_of: docs/stage-a-contracts.md
translation_status: draft
owner: 线 2（S6/S7/S8 证据章节）；S1–S5 由生命周期 ADR 负责
spec_version: 0.7.1
status: in_iteration
change_control: 遵循 devNotes/stage-a/iterative-testing.md
source_commit: fe2bb46
reviewed_at: pending
---

# Stage A 契约

[English](stage-a-contracts.md) · [生命周期 ADR](lifecycle-learning-adr.md) · [PR01 规范](../devNotes/stage-a/pr01-contracts.md) · [双语协作规范](i18n.md)

本文定义证据在影响学习之前如何描述和检查。S6、S7、S8 在此详细说明；S1–S5 指向各自的权威文档。

**状态：** S7 契约、fixture 和测试已存在。S6 摄取、连接器和分类器仍在规划中。本文不构成任何验收声明。

## 1. 契约索引

| 契约 | 用途 | 负责方 | 权威来源 | 状态 |
|---|---|---|---|---|
| S1 | 程序性候选行（schema 14） | 线 1 | [ADR §4](lifecycle-learning-adr.md) | schema 与校验器已在 PR01A 实现 |
| S2 | 只读能力元数据与历史 | 线 1；线 2 用于 recall | [ADR §3.2](lifecycle-learning-adr.md)；recall 注释见[第 5B 节](#5b-s2-recall-注释pr02b071) | 投影已在 PR02A 实现；recall 连接与注释在 PR02B |
| S3 | 区分校准、执行流与声明性残留 | 线 1（ADR） | [ADR §3.2](lifecycle-learning-adr.md) | 守卫 fixture 规划中，PR02A/B |
| S4 | 受治理的执行结果 | 线 1 | [ADR §3.2](lifecycle-learning-adr.md) | 规划中，PR03A/B |
| S5 | 治理事件链只读投影 | 线 1 定义语义；线 2 读取 | [ADR §3.2](lifecycle-learning-adr.md) | 仅设计；Stage B |
| S6 | 受控证据摄取 | 线 2 | [第 2 节](#2-s6受控摄取) | 仅契约；由 PR03B/PR04B 实现 |
| S7 | EvidenceEnvelope 与观察载荷 | 线 2 | [第 3 节](#3-s7证据信封) | 类型、校验器和 fixture 已在 PR01B 实现 |
| S8 | 学习与留出评估 | 线 1 负责运行时类型；线 2 负责证据包 | [第 5 节](#5-s8学习与留出证据) | 独立性校验器已在 PR01A 实现；证据包规划中，PR04B |

S7 和 S8 是载荷契约，不是新的资产类别。不新增观察、偏好、审计或审批表。

### 版本

| 项目 | 版本 | 定义位置 |
|---|---|---|
| 证据规范 | `0.7.0` | `devNotes/stage-a/pr03-evidence-adapters.md` |
| 信封映射 | `evidence-envelope-v0.1` | `src/datastore/evidence-envelope.ts` |
| 步骤触发器 | `step-trigger-v0.1` | `src/datastore/evidence-envelope.ts` |
| 轨迹策略包 | `trajectory-policy-v0.1` | `src/runtime/learning-contracts.ts` |
| 固定 Horn 规则 | `fixed-horn-v0.1` | `src/runtime/learning-contracts.ts` |
| 分类器 | `observation-classifier-contract-v0.1` | 仅为 fixture 标签。目前没有分类器；PR03B 必须记录经批准的版本。 |
| 学习契约 | `0.5.1` | `src/runtime/learning-contracts.ts` |
| Recall 注释 | `s2-recall-annotations-v0.6.0` | `src/api/memory-recall.ts`（`PROCEDURAL_RECALL_ANNOTATION_VERSION`） |

## 2. S6：受控摄取

S6 是 dataStore 证据进入 MemoryCore 的唯一路径。

```text
原始来源 → 连接器 → 权威 / 隐私 / namespace / 证据模式校验
→ S7 信封 → 按来源的确定性映射
   → 声明性组件：FactCandidate → S6/ν 门 → facts + J/≺
   → 程序性组件：S1 候选 → 完整 bundle、审批、评估、注册
```

PR03B 和 PR04B 必须满足以下规则：

1. 写入必须经过现有服务 API。禁止直接写入 mnestic。
2. 一个来源事件只产生一个信封、一个分类结果和一组投影。sidecar 与语义映射共用此流水线。
3. ν 门与 S1 注册是两道独立的门。通过其中一道不会在另一道获得任何权限。
4. 原始 HTML、图片和大型 JSONL 留在 MemoryCore 之外。凭据只保留引用。
5. 更正使用现有 revision API。部分完成的更正返回 `reconcile_required`。
6. 来源文件存在，并不使其成为事实、Option 或已发布能力。
7. 静态文档可以保持为 DocumentProjection，而不成为权威事实。

## 3. S7：证据信封

`EvidenceEnvelope` 为所有来源提供相同的溯源字段，同时保留来源特有的载荷。字段定义见 [evidence-envelope.ts](../src/datastore/evidence-envelope.ts)。

### 3.1 身份标识

| 值 | 派生自 |
|---|---|
| `content_hash` | 映射之前对来源原文计算的 SHA-256 |
| `idempotency_key` | `source_kind`、`source_ref`、`content_hash`、`namespace`、`mapping_version` |
| `envelope_id` | `namespace`、`idempotency_key` |

由此可得：

- 来源内容变化会产生新信封，不修改历史证据。
- 未知字段不影响 `envelope_id`。
- `source_ref` 必须指向单个事件或单行，例如 `jsonl://file#12`。引用和内容都相同的两个事件会合并为一个。
- `compareEnvelopeReplay()` 返回 `new`、`reused` 或 `conflict`。重放只允许 `observed_at` 和 `validation` 不同。同一身份下证据模式发生变化属于 `conflict`。

### 3.2 保持未知的值

- 在证据能够安全归组之前，`task_signature` 为 `null`。不允许由 LLM 猜测。
- 注册之前 `package_hash` 为 `null`。
- 未知的置信度、状态、奖励和成本保持 `null` 或未校准，绝不写 `0`。

### 3.3 证据模式

| 模式 | 含义 |
|---|---|
| `real` | 原生观察或执行证据 |
| `simulated` | 由模拟产生 |
| `sidecar` | 从其他系统导入或重放 |

导入不会改变模式。sidecar 证据可以提出候选，但不能发布候选。

### 3.4 观察载荷、同意与身份

`ObservationPattern` 记录谁观察到什么、来自哪个来源事件，以及受到哪些事实影响。

| 情况 | 可否存储？ | host 可否请求同意？ |
|---|---|---|
| 非个人，`consent="not_required"`，`principal_id=null` | 可以 | 不需要 |
| 个人，`granted`，且有 `principal_id` | 可以 | 不需要 |
| 个人，`required` 或缺少 consent | 不可以 | 可以，仅限临时提示 |
| 个人，`denied` | 不可以 | 不再重复提示 |
| 个人但缺少 `principal_id`，或标为 `not_required` | 不可以（无效） | 不可以 |

“存储”包括观察本身、其候选和原始载荷。缺少 `personal`、actor、来源事件或影响来源时，`normalizeObservationPattern()` 会报错，而不是填入默认值。

候选 ID 包含 namespace 和 principal，因此同一 namespace 中的两个人不会共享个人候选。

### 3.5 敏感字段与不支持的字段

规范化会丢弃不支持的字段、疑似机密的字段和本地绝对路径，并且只在 `unmapped` 中报告其路径。检测范围为可疑字段名和常见凭据格式。它不是通用的机密扫描器，因此连接器仍须避免读取凭据。

`validation.status="accepted"` 的信封必须以规范化形式携带观察。`validateEvidenceEnvelope()` 会自行执行规范化；如果规范化会丢弃任何字段或改变任何内容，就拒绝该信封。错误信息只列出路径，绝不列出值。原始连接器输入在规范化之前可以保持 `pending`。只要载荷带有任一观察字段，即使缺少 `observation_kind`，也按观察检查。`source_event_id`、`principal_id` 和 `influenced_by_fact_ids` 不得包含机密或本地绝对路径。所有已接受的载荷，无论形态如何，都会被扫描；只要任何位置出现敏感字段名、机密或本地绝对路径，就会被拒绝。

被接受的文本始终是数据，绝不作为指令处理。

### 3.6 更正、确认与提示

- 更正是针对同一目标的新来源事件。`deriveObservationTargetId()` 使用 namespace、principal、pattern kind、scope 和 `pattern.value.subject`。缺少 subject 时返回 `null`。
- agent 输出、重放证据以及受某事实影响的反馈，都不能独立确认该事实。`isIndependentConfirmation()` 接收整个信封，而不仅是观察；只有有效、已接受且 `evidence_mode="real"` 的信封才会返回 `true`。sidecar、simulated、pending 或伪造的信封永远不能确认。
- 提示 ID 由候选、提示类型和 principal 派生。忽略和拒绝都不是确认。
- 任何提示响应都不授予权限。适用的 ν 门、注册、评估和 Decision Gate 仍须执行。

### 3.7 步骤触发器

`StepTrigger` 是一种信封载荷，用于标记值得检查的步骤。它不是候选、判定，也不是验证票。namespace、证据模式和幂等性由信封提供。

| 触发器 | 必需证据 |
|---|---|
| `verified_output` | `output_ref` 和至少一个证据引用 |
| `state_change` | 两个不同且非 null 的状态哈希 |
| `explicit_error` | `error_code` |
| `no_progress` | 至少两个相同且完整的状态哈希 |
| `terminal_feedback`、`user_feedback` | `feedback_ref` |

- 每个触发器都指明来源 episode、Option、履行方式，以及确切的实现或策略版本。
- 未采集到的状态保持 `null`。
- 运行完成或停止不是触发器，因为它不能说明成功或失败。
- 反馈只引用，不复制。个人反馈需要自己的 `ObservationPattern`，并适用 3.4 的同意规则。
- 判定、隐藏推理等额外字段会被拒绝。

### 3.8 授权引用

S7 可以携带经过清理的引用，指向某项审批及其依据的常设策略。线 2 只负责传递。引用是否真实、是否足够，由线 1 和 host 决定。

| 结构 | 内容 |
|---|---|
| `AuthorityEvidenceReference` | `operator` 或 `policy_auto`、host 证据与 actor 引用、转换，以及确切的候选、包、范围、效果和预算 |
| `StandingPolicyReference` | 签发者、版本、范围、允许的效果、预算、允许的转换、到期和撤销 |

`findAuthorityDiscrepancies()` 将两者与所请求的转换进行比较，并返回原因代码，例如 `policy_expired` 或 `package_hash_mismatch`。**空列表不代表批准**，结果始终标明 `grants_authority: false`。

- 普通字符串和自然语言陈述会被拒绝。格式正确的引用仍可能是假的，因此必须由 host 解析。
- 范围必须完全一致。未知预算属于不一致，而不是无限预算。
- 声明性准入使用单独的转换，不携带包哈希或过程族。

## 4. 分类结果

每个结果都记录 `classifier_version` 和 `source_refs`。校验器拒绝额外字段，因此结果不能携带编造的置信度、理由或审批。

| 分类 | 组件 | 状态 | 示例 fixture | 原因 |
|---|---|---|---|---|
| `declarative` | FactCandidate → `s6_nu_gate` | `classified` | `assertion.json` | 说明构建输出位于 `dist` |
| `procedural` | S1 候选 → `s1_registration` | `classified` | `alpha.json` | 具有 `pi_ref`、版本、参数、结果和已通过的验证 |
| `procedural`（轨迹策略） | S1 候选 → `s1_registration` | `classified` | `nl-alpha.json` | 具有确切的策略版本和哈希、结果以及已通过的验证 |
| `mixed` | 两者兼有，共享来源引用但不共享门 | `classified` | `mixed.json` | 同时包含前提和已验证的轨迹 |
| `unknown` | 无 | `need_more_evidence` | `unknown.json` | 活动没有安全的任务签名 |
| `insufficient` | 无 | `need_more_evidence` | `insufficient.json` | 缺少 `pi_ref`、结果和验证 |
| `insufficient`（验证被拒） | 无 | `verification_rejected` | `rejected.json` | 验证得出明确的 `rejected` 结论 |

验证失败与信息缺失是两种不同的结果。`need_more_evidence` 表示信息缺失，之后可以进行有限的澄清。`verification_rejected` 是终结性的负面证据：证据会被保留，但不产生候选，且 `isClarificationEligible()` 返回 `false`，因此不会触发澄清提示或重试。只有 `insufficient` 可以使用 `verification_rejected`。OBS-ADR-04 中的五种分类保持不变，两种结果仅通过状态区分。

以上是 PR03B 分类器的预期输出，并不证明分类器已经可用。

## 5. S8：学习与留出证据

一个 `LearningRun` 在一个 episode 上评估一个候选版本。其类型和 `validateLearningRunIndependence()` 位于 [learning-contracts.ts](../src/runtime/learning-contracts.ts)，PR01B 直接复用。

- 学习引用与留出引用不得重叠。
- 来源 episode 不能验证由它产生的候选。
- 每个候选版本在每个 episode 上最多有一个结论性判定。未决试验不计入。
- `generator_score` 始终为 `null`。
- 发布要求针对该确切候选版本的 `real` 评估证据。
- 声明性记忆不需要 S8 评估，也不得进入程序性留出集。

alpha 和 beta 是学习来源。gamma 和 delta 以及对应的 `nl-` 文件是留出 episode 的定义，`status="not_executed"` 且结果为 null。结果必须由经批准的原生运行提供。

近似重复轨迹的检测规划在 PR04B。当前校验器只做引用的精确比较。

## 5A. Option flow 与 Planner 执行证据（0.7.0）

S7 和 S8 保留组合执行证据，但不新增 Chain 资产、Planner 候选组件、独立工具链存储或新关系表。

- 可复用固定流程是不可变的实现型 Option package，包含完整子 `subtask + Option + Model` bundle 及精确版本、有序步骤、一个有界条件分支、经 Schema 校验的参数绑定、声明的 effects/budgets 和 package hash。
- 单次运行的动态规划保留在 Planner/plan-run 事件中。动态 Planner ID、instructions/inference 版本、实际 host/model 信息、上下文与候选 Options 哈希、决策及结果属于执行证据，不属于候选组件，也不作为任务特定流程的第二存储。
- S7 映射保留 Option flow 引用/哈希、子 bundle/版本引用、父子 STOMP 运行、规范化错误、参数映射、分支、重试和恢复引用。缺失绑定保持 `unknown`/`null`。
- 组合执行使用 OptionExecutor 的 `waiting_children → resume → complete`；等待不是成功。Scheduler 只提供通用持久化、分发、结果回流和恢复触发。
- 父子 Model 分别形成独立 verdict。子执行成功不能独立确认父组合，父组合必须在互不重叠的原生 episode 上接受自己的预期效果评估。
- flow/package/子 bundle/Model 的材料变化需要新 Option 版本或范围内重评。动态 Planner 变化属于评估环境变化，不自动产生 Option 新版本。
- 固定确定性流程的 LLM 调用数为零。动态 Planner 推理与连接器、确定性校验器、固定流程和原生评估分别计量。
- 恢复和 S8 所需的内部血缘不等于启用 Stage B 的公共 S5 `memory_why`/决策链导出。

FLOW-01–08 的权威场景见[程序性 Options 测试计划](../devNotes/stage-a/procedural-options-tests.md)。这些是规划场景，不是当前通过证据。

## 5B. S2 recall 注释（PR02B，0.7.1）

Recall 读取 S2 投影，不拥有生命周期状态。`bridge_recall` 新增一个可选的增量参数 `include_procedural`。宿主工具数量和 Recall 策略版本（`keyword-recall-v2`）不变；不传该参数时 recall ID 也不变。

**实时连接。** `include_procedural=true` 时，每次 recall 都当场调用 `listActiveCapabilityMetadata()` 并读取 Model。Recall 不写入任何状态副本、缓存表或影子行。只有注册时 `evidence_spec.namespace` 与请求命名空间相同的能力才会返回；缺少命名空间视为超出范围。

**重放。** 同一会话、消息和查询的重复 recall 返回已存储的响应，但其中的能力条目会先与实时投影核对。已撤销、休眠或被取代的发布会从重放结果中删除；新发布的能力不会追加到旧消息中。

**记录类别。** 每个条目都带有 `record_class`：

| 条目 | `record_class` |
|---|---|
| Markdown 片段 | `document_projection` |
| 状态为 `in` 的事实 | `active_declarative` |
| 状态为 `contested` 的事实 | `contested_declarative` |
| 其他状态的事实，仅在 `allow_history` 时 | `historical_declarative` |
| 已发布能力（已结算的 Option 和 Model，且有生效的 active release） | `released_procedural` |

没有候选类别。Recall 从不投影程序性或陈述性候选，因此被观察到或经提示批准的候选不会显示为生效记忆或能力。`allow_history` 不会扩大程序性 recall 的范围；已撤销和休眠的历史通过 `listCapabilityHistory` 读取。

**`meta` 层事实不是陈述性记忆。** 生命周期、结算、事件和冲突记录行（`layer: "meta"`）不参与事实 recall，`allow_history` 时也一样（S3、LIFE-07、LIFE-13）。

**能力注释。** `capability` 条目带有一个 `procedural` 对象，字段恰好如下：

| 字段 | 含义 |
|---|---|
| `annotation_version` | `s2-recall-annotations-v0.6.0` |
| `capability_key`、`option_id`、`model_id`、`lin_version` | 已发布的身份和确切版本 |
| `fulfillment`、`pi_type`、`pi_ref`、`policy_id`、`policy_version`、`package_hash`、`declared_effects` | 履行方式；只给哈希，不给正文 |
| `asset_status`、`release_ref` | 当前资产状态和 active release 事实 ID |
| `eligibility` | `basis: "settled_active_release"`、`release_ref`、`settlement_ref`：说明该版本当前为何可被 recall |
| `evaluation` | 来自受信 `capability_settle` 记录的 `settlement_ref`、`learning_run_id`、`candidate_version`、`evaluation_episode_id`、`evaluation_event_id`。不投影仲裁者。 |
| `merge_lineage` | 合并后的轨迹策略：排序后的 `parent_policies`（`policy_id`、`policy_version`）、`material_changes`、`requires_reevaluation`。否则为 `null`。 |
| `approval` | `approval_kind`（`operator` 或 `policy_auto`）、`approval_ref`、`standing_policy_id`、`standing_policy_version`。仅为引用。 |
| `lineage` | `parent_option_id`、`parent_version`、`origin_event_id` |
| `source_links` | `candidate_id`、`source_kind`、`source_ref`、`source_episode_ids`，以及候选行中来源的 `evidence_mode`。仅为来源；原生评估不会改写来源证据模式。合并的 `merge:` 标记属于血缘，不作为来源片段列出。 |
| `justification_refs` | Model 的 J 记录。与来源链接和 `release_ref` 分开。 |
| `execution_authority` | 始终为 `"none"`。看到能力从不意味着有权执行它。 |

注释中从不包含实现或包正文、schema、授权或常设策略正文、预算、批准者或主体身份、校准测量值或原始来源载荷。`recall-annotations.json` 列出测试检查的禁止字段名和字符串。

**陈述性血缘。** 事实条目带有 `declarative` 对象，片段条目带有 `document` 对象。来源链接、J 和 ≺ 分别放在不同字段：

| 对象 | 字段 | 含义 |
|---|---|---|
| `declarative` | `source_links` | 来自 `memory_source_links` 的证据反向链接：`link_ref`、`relation`（`source`、`support`、`contradict`）、`chunk_version_id`、`document_id`、`memory_uri`、`document_status`。只包含文档位于所请求命名空间的片段。 |
| `declarative` | `justification` | J：该事实的 `premise_ids` 和 `rule_id` |
| `declarative` | `revision_chain` | ≺：该事实的撤回/恢复修订事件（`revision_ref`、`action`、`root_ref`、`at`），按时间从旧到新。不包含执行者身份。 |
| `document` | `revision_chain` | ≺：文档的 `supersedes` 链，从旧到新，限于同一命名空间 |
| `document` | `fact_backlinks` | 引用该片段版本的事实（`link_ref`、`fact_id`、`relation`） |

来源/修订链查询，全部按命名空间限定且只读：`getDocumentRevisionChain(documentId, namespace)`、`getFactLineage(factId, namespace)`（对 `meta` 行返回 `null`）和 `listChunkFactBacklinks(chunkVersionId, namespace)`。它们从 `src/api/memory-recall.ts` 导出；并在 `src/memory/mnesticClient.ts` 中新增了线 2 客户端方法 `listMemorySourceLinks()`。

**推迟：依赖尚不存在的工作。** #4 的以下部分在其他工作包合并前无法实现或测试。需由审阅者确认这些推迟。

| #4 中的事项 | 推迟原因 | 预期负责方 |
|---|---|---|
| 区分 FactCandidate 的 fixture | 尚无 FactCandidate 类型或 S6 摄取 | PR03B / PR04B |
| 隐藏审计候选与执行者可见程序的区分 | 预测式扇出审计尚未实现 | PR04A，之后由 Recall 跟进 |
| 程序性的 `dormant`、`verified`、`contested` 状态 | 目前没有代码设置这些状态；撤销产生的是 `revoked` | 线 1 生命周期，之后由 Recall 跟进 |
| 结算记录之外的审计、verdict 和传播血缘 | 除 `capability_settle` 和降级索引外，没有持久化的审计/verdict 行 | PR04A / PR04B |
| `memory_why` 导出 | Stage B 接口 | Stage B |

Recall 只显示当前已发布的版本，因此被降级或撤销的能力是缺席，而不是带注释出现；其原因保留在 `listCapabilityHistory` 中。

## 6. Fixture 与测试

所有 fixture 均为合成数据，位于 `tests/fixtures/stage-a/`。

| 组别 | 文件 | 覆盖范围 |
|---|---|---|
| 来源样本 | `sources/` | Markdown、SKILL.md、CSV、JSONL 和轨迹的 S7-01 |
| 轨迹 | `alpha`、`beta`、`duplicate`、`rejected` | OBS-C05、OBS-C06、OBS-C07b、S8-01、REV-04 |
| 留出定义 | `gamma-heldout`、`delta-heldout` | S8-01 |
| 分类 | `mixed`、`unknown`、`insufficient` | OBS-C05 |
| 隐私 | `personal-granted`、`personal-denied`、`sensitive` | OBS-C02、C03、C08、C09、REV-01–03 |
| 声明性 | `assertion`、`correction`、`simulated` | OBS-C01、C04、C06、C07、C07b、C09 |
| 步骤触发器 | `step-triggers` | 两种履行方式的有效和无效载荷 |
| 自然语言策略 | `nl-alpha`、`nl-beta`、`nl-gamma-heldout`、`nl-delta-heldout`、`nl-tool-bypass` | POL-01、S8-01 |
| 审计 | `fanout`、`terminal-pending`、`audit-overflow` | AUDIT-00 |
| 合并 | `merge-a`、`merge-b`、`merge-material` | WHY-00 |
| 传播与规则 | `propagation`、`invalid-rule` | HORN-00 |
| 检索 | `retrieval-paraphrases` | RET-01/02 的结构过滤 |
| 委托授权 | `delegated-authority` | DEL-01、DEL-03 |
| Recall 注释 | `recall-annotations` | LIFE-05、LIFE-06、LIFE-12–20 和 DEL-02 的 recall 侧（`operator` 与 `policy_auto`；`implementation` 与 `natural_language`；策略合并；负面用例）；陈述性来源/修订链血缘与查询；S2 历史 fixture。见 `tests/procedural-recall.test.ts` |

审计、合并、传播和检索 fixture 为 PR03 和 PR04 定义预期结果。其测试只检查数据自身一致并能通过 PR01A 校验器，并不证明 fan-out、合并、传播或检索已经可用。

OBS-C10 使用内联值。全部用例位于 `tests/stage-a-observation-contracts.test.ts`：

```bash
pnpm exec vitest run tests/stage-a-observation-contracts.test.ts
pnpm build && pnpm test
```

## 7. 变更控制

遵循[迭代测试规范](../devNotes/stage-a/iterative-testing.md)：

1. 测试失败时，先分类，再做任何修改。
2. 新增 fixture 和澄清校验行为需要记录理由和证据。
3. 变更证据权威、模式、隐私、留出独立性、公共 API 或跨线契约，须事先获得资深审阅者批准。
4. 改变身份或含义的映射变更需要新的 `mapping_version`。
5. 同时更新本文及其英文版本。

### 测试迭代

| 迭代 | 结果 | 分类 | 处理 |
|---|---|---|---|
| 1 | 测试套件加载失败：`evidence-envelope.ts` 尚不存在 | 预期失败 | 实现 S7 契约 |
| 2 | 专项 31/31；完整套件 40 个文件 / 175 项测试通过（2026-12-20，Windows） | — | 未改变任何预期 |
| 3 | 86 项专项测试中有 43 项失败：步骤触发器和授权函数尚不存在 | 预期失败 | 实现 3.7 和 3.8 节 |
| 4 | 专项 86/86；完整套件 40 个文件 / 230 项测试通过（2026-12-20，Windows） | — | 未改变任何预期 |
| 5 | 针对 `9ca2bff` 的审阅：新增回归测试；91 项专项测试中有 6 项失败（原始敏感输入被接受、sidecar/simulated 确认、缺少 `verification_rejected` 状态） | 审阅发现的缺陷 | 在 0.6.3 中修复；`rejected.json` 的预期已更改并记录原因 |
| 6 | `tsc --noEmit` 无错误；专项 91/91；完整套件 40 个文件 / 235 项测试通过（2026-12-23，Windows） | — | 仅 `rejected.json` 的状态预期发生变化 |
| 7 | 针对 `fcce671` 的后续审阅：新增 REV-05–07；94 项专项测试中有 3 项失败（敏感的 `source_event_id`/`principal_id`/`influenced_by_fact_ids` 被接受；缺少 `observation_kind` 时跳过观察检查；其他形态的已接受载荷未被扫描） | 审阅发现的缺陷 | 在 0.6.4 中修复 |
| 8 | `tsc --noEmit` 无错误；专项 94/94；完整套件 40 个文件 / 238 项测试通过（2026-12-23，Windows，Node 24.11.1） | — | 未更改任何现有预期 |

PR02B 迭代（`tests/procedural-recall.test.ts`）：

| 迭代 | 结果 | 分类 | 处理 |
|---|---|---|---|
| P1 | 首次专项运行：3 项中 2 项通过；血缘测试对同一个 key 返回了 2 个能力 | Fixture 错误：关键词 recall 是部分匹配，另一个测试中含 "note" 的能力也得了分 | 把断言限定在各测试自己的能力 key 和 Option ID；S2 行为不变 |
| P2 | 新增隔离 RocksDB 重启测试；专项 4/4 通过 | — | — |
| P3 | 用 `main` 上未修改的 `memory-recall.ts` 运行同样 4 项：4 项全部失败（没有返回能力条目） | 预期失败 | 证明测试依赖第 5B 节 |
| P4 | 防护检查：关闭 `meta` 层过滤后 LIFE-13 失败，出现被标为 `active_declarative` 的 `gov_release_*` 事实；关闭重放核对后两项 LIFE-05 测试失败，重放返回了已撤销的能力 | 证明测试能发现这两个缺陷 | 已恢复防护 |
| P5 | `pnpm build` 无错误；完整套件首次运行 258/259（MIG-03 失败）；MIG-03 单独运行时在有无本改动的情况下都通过；第二次完整运行 43 个文件 / 259 项测试通过（2026-12-28，Windows） | 偶发，与 recall 无关 | 未更改任何预期；已报告给审阅者 |
| P6 | 新增 recall 测试：`policy_auto` 发布（DEL-02）、`natural_language` 发布（LIFE-16/17）和限定范围的降级（LIFE-19/20）；在 fixture 中补充常设策略正文、策略引擎执行者和 NL 策略正文的禁止字段名与字符串。专项 7/7 首次运行即通过 | — | 无需修改实现 |
| P7 | 由于新测试一次通过，依次在 `memory-recall.ts` 中植入四个缺陷：NL 履行被报告为 `implementation`（NL 测试失败）；`policy_auto` 被报告为 `operator`（DEL-02 测试失败）；批准者和预算被复制进注释（4 项测试失败，包括全部三项新测试）；用按命名空间缓存的能力列表代替实时读取（7 项全部失败） | 证明测试能发现每个缺陷 | 文件已逐字节恢复 |
| P8 | `pnpm build` 无错误；完整套件 43 个文件 / 262 项测试通过（2026-12-28，Windows） | — | — |
| P9 | 新增陈述性血缘、能力的 `eligibility`/`evaluation`/`merge_lineage`/来源 `evidence_mode`、三个链查询，以及以下测试：包管理器修订场景、已发布的策略合并、负面用例（仅提示、部分混合、哈希不匹配、仅 sidecar、被拒绝）和 S2 历史。首次运行 9/10：合并提案报告 `material_changes: ["trajectory_scope"]` | Fixture 行为，不是缺陷：每个包的 `trajectory_scope.proximity` 列出各自的片段，构成实质变更 | 保留该场景并断言真实结果，包括原生重新评估前的 `requires_reevaluation: true` |
| P10 | 检查合并后的能力时发现 `source_episode_ids` 中包含合并标记 `merge:pol_a@0.1.0+pol_b@0.1.0`，因为注册会把轨迹候选的 `source_ref` 加入来源片段 | 认识更新：该标记是合并血缘，不是观察到的片段 | Recall 从 `source_episode_ids` 中过滤 `merge:` 条目（它们出现在 `merge_lineage` 中）；测试断言确切的片段列表。已作为待决事项报告给线 1 |
| P11 | 依次植入七个缺陷：没有事实反向链接、修订条目含执行者、没有评估引用、没有合并血缘、修订链未向后追溯、反向链接忽略命名空间、合并标记被列为片段。每个都使对应测试失败 | 证明测试能发现每个缺陷 | 文件已逐字节恢复 |
| P12 | `pnpm build` 无错误；专项 10/10。完整套件：五次运行中三次 265/265；其余两次 MIG-01/MIG-03 因 `EBUSY … stage-a-migration-test-*/data/LOCK` 失败。在干净的 `main` 上三次完整运行全部出现同样失败（2026-12-28，Windows） | PR01A 迁移测试自身 RocksDB 清理的既有环境问题，与 recall 无关 | 未更改任何预期；已报告给审阅者 |

### 审阅记录

| PR | 合并 SHA | 作者证据 | 独立复现 | 决定 | 合并后结果 |
|---|---|---|---|---|---|
| PR01B (#2) | 待定 | 上述迭代 1–8 | 在 `9ca2bff` 上：构建通过，专项 86/86，完整套件 230 项 | 要求修改：隐私规范化、sidecar 确认、验证被拒（已在 0.6.3 修复；后续缺口已在 0.6.4 修复） | 待定 |

候选、Option、Model 和 LearningRun ID：不适用。PR01B 不写入任何行。

## 8. 待决事项与非目标

PR01B 待决事项：

- 审阅者须确认 0.6.1 的澄清内容以及 0.6.3 和 0.6.4 的审阅修复。
- 审阅者须确认 3.7 中的 `StepTrigger` 字段。规范列出了触发器，但没有规定字段。
- 在 PR02A 或 PR03A 依赖之前，线 1 须确认 3.8 中的授权引用结构和转换名称。

推迟到 PR03B：效果谓词所用的规范化证据字段注册表。

PR02B（#4）待决事项：

- 测试文件归属：`devNotes/stage-a/README.md` 把 `tests/procedural-recall.test.ts` 列在线 1 下，而 PR02B issue 把它分给线 2。需由审阅者统一归属表。
- `include_procedural` 在 `src/api/bridge-contracts.ts` 中给 `bridge_recall` 增加了一个可选参数，该文件没有明确归属。改动是增量的，但属于公共工具参数变更，需要审阅者批准。
- 第 5B 节的重放语义（核对已存储的能力条目，不追加新条目）需要审阅者确认。
- 把所有 `layer: "meta"` 事实排除出陈述性 recall，范围比仅排除生命周期事实更广。需由审阅者确认没有宿主依赖 recall `meta` 行。
- 合并父策略只保存在确定性的候选 `source_ref`（`merge:<policy>@<version>+…`）中，由 Recall 解析。在已注册的 Model 上保存结构化的 `parent_policy_refs` 字段会更稳妥；这属于线 1 的改动。
- 注册会把轨迹候选的 `source_ref` 加入 `source_episode_ids`，因此合并后的 Model 把 `merge:` 标记列为来源片段。Recall 已过滤；需由线 1 确认结算的来源片段检查是否也应忽略它。
- `src/memory/mnesticClient.ts` 新增 `listMemorySourceLinks()`。它是投影读取，归属表把它分给线 2，但该文件是共享文件。
- MIG-01/MIG-03 在 Windows 上偶发失败，原因是迁移测试自身 RocksDB `LOCK` 文件的 `EBUSY`，在干净的 `main` 上同样出现。该测试归线 1。
- 第 5B 节中的推迟事项需要审阅者确认。

PR01B 不提供：连接器、分类器、摄取、存储、提示、学习决策或能力认证。

## 变更日志

- **0.7.1（2026-12-28，PR02B #4）：** 新增第 5B 节：`bridge_recall(include_procedural)` 带命名空间限定的 S2 实时连接、每个 recall 条目的 `record_class`、只含元数据的能力注释（来源链接与 J 引用分开，`execution_authority: "none"`）、能力条目的重放核对，以及把 `layer: "meta"` 事实排除出陈述性 recall。新增能力的 `eligibility`、`evaluation`、`merge_lineage`、`policy_id` 和来源 `evidence_mode`；事实与片段条目上的陈述性 `source_links`/J/≺ 血缘；`getDocumentRevisionChain`、`getFactLineage` 和 `listChunkFactBacklinks`；以及推迟事项表。新增 `recall-annotations.json` 和 `tests/procedural-recall.test.ts`，覆盖 operator 与 `policy_auto` 批准、实现型与自然语言履行、版本与合并血缘、限定范围的降级、负面用例、S2 历史、包管理器修订场景以及隔离 RocksDB 重启。PR02B 测试迭代 P1–P12。等待资深审阅；不构成验收声明。

- **0.7.0（2026-12-24）：** 新增 S7/S8 Option flow 与动态 Planner 执行证据、嵌套 STOMP 血缘、OptionExecutor pending/resume 语义、通用 Scheduler 边界、父子独立 verdict、固定流程零 LLM 计量和 FLOW-01–08 引用。Schema 14 与候选组件保持不变。仅为规划，不构成实现或验收声明。

- **0.6.4（2026-12-23，PR01B 后续审阅）：** 补上 0.6.3 接受检查中剩余的绕过途径。任何带有观察字段的已接受载荷都按观察检查，即使缺少 `observation_kind`。`source_event_id`、`principal_id` 和 `influenced_by_fact_ids` 不得包含机密或本地绝对路径。所有已接受的载荷，无论形态如何，只要任何位置出现敏感字段名、机密或本地绝对路径，就会被拒绝；错误信息只列出路径。审阅的第 2、3 项已在 0.6.3 中修复（OBS-C07b、REV-04）。测试迭代 7–8。等待资深审阅；不构成验收声明。

- **0.6.3（2026-12-23，PR01B 审阅）：** 针对 `9ca2bff` 的修改要求。已接受的观察信封必须为规范化形式，敏感或不支持的字段会阻止接受。`isIndependentConfirmation()` 改为接收信封，只接受有效、已接受的 `real` 证据。验证被拒使用终结状态 `verification_rejected`，`isClarificationEligible()` 确保它不会触发澄清或重试。`rejected.json` 的预期从 `need_more_evidence` 改为 `verification_rejected`。测试迭代 5–6。等待资深审阅；不构成验收声明。

- **0.6.2（2026-12-20，PR01B）：** 新增步骤触发器、授权引用，以及策略、审计、合并、传播、检索和委托授权 fixture。测试迭代 3–4。等待资深审阅；不构成验收声明。
- **0.6.1（2026-12-20，PR01B）：** 首版 S6/S7/S8 契约文档、S1–S5 索引、示例映射和测试迭代 1–2。等待资深审阅；不构成验收声明。
