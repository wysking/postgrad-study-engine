<div align="center">

<img src="docs/assets/social-preview.jpg" alt="Postgrad Study Engine — Long-term memory engine for AI tutors (Kaoyan, FSRS, Spaced Repetition)" width="100%" />

# Postgrad Study Engine

### Long-term Memory Engine for AI Tutors & Adaptive Learning

<sub>面向 <b>考研（Kaoyan）</b> 与长期备考的开源 <b>AI Tutor</b> 长期记忆底座 · 同样面向全球 <b>AI 私教 / Adaptive Learning / Agent Memory</b> 开发者：Append-Only Git 账本、半衰期遗忘曲线拟合、可选 <b>FSRS</b>、错因诊断准入与约束先修调度</sub>

<br />

[![Open In Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/wysking/postgrad-study-engine/blob/main/demo.ipynb)
[![Release](https://img.shields.io/github/v/release/wysking/postgrad-study-engine?style=flat-square&color=C83E2B&labelColor=1C1C1E)](https://github.com/wysking/postgrad-study-engine/releases)
[![Core Tests](https://img.shields.io/github/actions/workflow/status/wysking/postgrad-study-engine/test.yml?branch=main&style=flat-square&label=Core%20Tests&labelColor=1C1C1E)](https://github.com/wysking/postgrad-study-engine/actions/workflows/test.yml)
[![Python 3.12](https://img.shields.io/badge/Python-3.12%20%C2%B7%20Zero%20Deps-3776AB?style=flat-square&labelColor=1C1C1E)](scripts/study.py)
[![XERJ Corpus Hub](https://img.shields.io/badge/XERJ%20Corpus-wysking--postgrad--study--engine-0E7490?style=flat-square&labelColor=1C1C1E)](https://hub.xerj.org/corpus/wysking--postgrad-study-engine)
[![License](https://img.shields.io/badge/License-MIT%20AND%20CC--BY--4.0-2E7D32?style=flat-square&labelColor=1C1C1E)](LICENSE)

<br />

**简体中文** · [English](README.en.md)
&nbsp;&nbsp;|&nbsp;&nbsp;
[Colab 在线体验](https://colab.research.google.com/github/wysking/postgrad-study-engine/blob/main/demo.ipynb) · [Architecture Reference](docs/ARCHITECTURE_REFERENCE.md) · [llms.txt](llms.txt) · [双 AI 接入（Gemini / ChatGPT）](docs/AI_INTEGRATIONS.md) · [贡献指南](CONTRIBUTING.md)

</div>

---

> **用 AI 刷题最可惜的不是“没听懂”，而是换个聊天窗口一切归零；传统背卡工具（Anki）又装不下数学推导的卡点与提示过程。**  
> **Postgrad Study Engine** 将公开可复用的核心引擎（**Core**）与学习者的私有 Git 档案库（**Vault**）彻底解耦：通过纯文本 JSONL 账本、幂等 `inbox`/`outbox` 回执、**6 维证据准入**与**半衰期 / 可选 FSRS 拟合**，让 AI 私教真正记住你会什么、卡在哪。

<div align="center">

<img src="docs/assets/demo.png" alt="Postgrad Study Engine 14-day demo dashboard (fictional-14-days): fitted forgetting curves, AI closed-book probes, prioritized due work, and knowledge unit mastery" width="100%" />

<sub>▲ 运行内置虚构示例 <code>fictional-14-days</code> 生成的真实本地仪表盘（<code>reports/demo.html</code> 零 JS 实测输出，仅展示软件行为）</sub>

</div>

## ⚡ 3 行跑通最小 Demo（或点 [Open in Colab](https://colab.research.google.com/github/wysking/postgrad-study-engine/blob/main/demo.ipynb) 零安装体验）

```sh
git clone https://github.com/wysking/postgrad-study-engine.git
cd postgrad-study-engine
python -m scripts.study demo --vault ../study-demo
```

打开生成的 `../study-demo/reports/demo.html` 即可查看上方仪表盘（纯 Python 3.12 标准库运行，零第三方依赖、无需 API Key）。

<details>
<summary>展开：查看完整虚构数据 CLI 闭环命令（遗忘曲线拟合、前瞻评估、合成校准自检与离线助教）</summary>

以下命令均作用于隔离的虚构演示目录 `../study-demo`（对应 `examples/courses/fictional-14-days.json`，9 个知识单元、15 条事件，严禁混入真实私人档案）：

```sh
python -m scripts.study today --vault ../study-demo --as-of 2026-08-15T09:00:00Z
python -m scripts.study fit --vault ../study-demo --as-of 2026-08-15T09:00:00Z
python -m scripts.study evaluate --vault ../study-demo --as-of 2026-08-15T09:00:00Z
python -m scripts.study dashboard --vault ../study-demo --as-of 2026-08-15T09:00:00Z
python -m scripts.calibration_check
```

</details>

> ⭐ **如果你也希望 AI 私教记住每次推导卡点与遗忘曲线，或正在构建带长期记忆的 AI Tutor / 自适应学习系统，欢迎点个 Star 支持！**

---

## 🏗️ 系统架构总览（Public Core × Private Vault）

```mermaid
flowchart LR
    U["AI 客户端 (Gemini / ChatGPT / Codex / CLI)"] -->|"save_study_record / 结构化作答"| IN["无服务器接入或本地 CLI (Apps Script Code.gs / GitHub Actions / study.py)"]
    AK["AnkiWeb 伴侣 (只读 sync_anki_vocab.py / 自适应控量)"] -->|"2天滚动复习摘要 & 易忘词"| IN
    IN -->|"Schema 1.0 校验 + SHA-256 去重 + OS 锁"| PROC["幂等交易管线 (process_inbox.py -> outbox 回执)"]
    PROC -->|"保留前序字节 / 只追加"| LEDGER["双轨账本 (records/study_records.jsonl + events/learning_events.jsonl)"]
    LEDGER --> RED["6维证据归约 & 错因准入 (reducer.py / heuristic-evidence-0.2)"]
    LEDGER --> MOD["半衰期 MAP & 技能风险 (learning_models-0.2 + 可选 py-fsrs 6.3.2)"]
    RED --> SCH["约束先修调度器 (scheduler.py / constrained-priority-0.2)"]
    RED --> OUT["上下文胶囊 & 零 JS 仪表盘 (learner_context.md / reports/demo.html)"]
    MOD --> OUT
    SCH --> OUT
    OUT -->|"下次对话自动载入记忆"| U

    style U fill:#1C1C1E,stroke:#555555,color:#F5F5F5
    style PROC fill:#C83E2B,stroke:#9E2F20,color:#FFFFFF
    style LEDGER fill:#1F2937,stroke:#4B5563,color:#F9FAFB
    style OUT fill:#1C1C1E,stroke:#C83E2B,color:#F5F5F5
```

---

## ✅ 核心特性与能力边界对照表（已实现 vs. 可选模块 vs. 非目标）

| 层级 | 模块 / 能力 | 实装依据与约束说明 |
| :--- | :--- | :--- |
| **核心已实现**<br><sub>Python 3.12 标准库 · 零第三方依赖</sub> | **双轨只追加账本 + 14 份 JSON Schema** | `events/learning_events.jsonl`（正式评估）与 `records/study_records.jsonl`（轻量开放记录）隔离存储；追加时保留原文件字节前缀（`contracts.py`, `study_records.py`） |
| **核心已实现** | **幂等 `inbox`/`outbox` 事务管线** | 9 种结构化操作、规范化 SHA-256 哈希防重、自动拦截完整聊天记录、OS 内核非阻塞文件锁、临时暂存 + 回执最后发布 + 失败回滚、`--retry-failed`（`process_inbox.py`） |
| **核心已实现** | **6 维证据准入与确定性状态归约** | `heuristic-evidence-0.2` 区分理解/回忆/独立/迁移/延迟/限时；猜对、提示辅助、过程存疑或无实测用时不计入独立正向证据；`mastery_overall` 在覆盖度与重复独立成功前保持 `null`（`reducer.py`） |
| **核心已实现** | **错因修订链与模糊草稿准入门槛** | 同 `diagnosis_id` 通过 `supersedes_event_id` 线性追加；草稿存在 `transcription_uncertainty` 时拒绝仅凭 `draft_check` 确认错因，必须引用清晰同题/关联作答（`contracts.py`） |
| **核心已实现** | **个人半衰期遗忘曲线 MAP 与前瞻评估** | `learning-models-0.2` 采用有界对数半衰期网格 MAP（3 天先验、`[0.125, 365]` 天）、`Beta(1,1)` 观察任务风险、严格时间分组 Brier/Log Loss 评估及 24 虚构学习者合成自检（`learning_models.py`, `calibration_check.py`） |
| **核心已实现** | **约束先修调度器与零 JS 仪表盘** | `constrained-priority-0.2` 基于有状态上限动态规划（显式声明 `optimality_claim: "none"`），执行预算、时区 `as_of`、先修门槛（默认 `0.55`）与单科上限；生成内联 SVG 离线报告（`scheduler.py`, `learning_context.py`） |
| **可选模块** | **Py-FSRS 6.3.2 适配器** | `fsrs_adapter.py` 锁定 `fsrs==6.3.2`，要求显式观察的 `1..4` 评分与完整中间暴露历史、禁用随机 fuzzing、`--optimize` 标注 `in_sample_not_validation`，**不改动**全局调度器 |
| **可选模块** | **Gemini 原生桥接 / ChatGPT Skill / OpenAI API** | Apps Script V8（`Code.gs`）实现 Drive v3 原地快写与 Gmail 草稿上行（零远程 MCP、零 `doPost`）；`skills/study-tutor/SKILL.md` 适配 Codex/ChatGPT；`teaching.py` 支持可选 `store: false` 调用 |
| **可选模块** | **AnkiWeb / AnkiDroid + FSRS 词汇套件** | `sync_anki_vocab.py` 为**严格只读**（`upload=False`, SQLite `mode=ro`，忽略私人助记）；`anki_adaptive.py` 动态计算次日 `newLimit`；`anki_vocab_studio.py` 支持显式 opt-in 增量写回 `Private_Hook`/`newLimit`，**无条件拒绝 `full_upload`**，绝不改 FSRS 权重 |
| **明确非目标** | **未实测人类校准与自动提分承诺** | 本仓库**不**宣称真实提分或省时效果，**不**提供托管 Web SaaS、跨学习者数据池或 BKT/DKT 认知诊断；模型拟合结果仅作可解释参考，不取代真实评估或默认接管调度（见 [校准报告](docs/CALIBRATION_REPORT_0_5_0.md)） |

---

## 🎯 典型应用场景（双轨受众）

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>📚 场景 1：考研（Kaoyan）与长周期备考</h3>
      <ul>
        <li><b>多学科推导与错因追踪</b>：数学/物理化学/专业课拆解至原子知识单元，严格区分「独立做出」与「提示后做对」，拒绝虚假掌握。</li>
        <li><b>手机背词 + AI 阅读复现</b>：AnkiDroid (FSRS) 手机刷词，夜间通过 <code>sync_anki_vocab.py</code> 只读同步易忘词进 Vault，配合自适应控量防止 Day 7–14 复习雪崩。</li>
        <li><b>跨模型换端不丢记忆</b>：手机用 Gemini（Google Drive/Gmail 原生桥接），电脑用 Codex / ChatGPT / 本地 CLI，读写同一份私有 Git Vault。</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>🛠️ 场景 2：AI Tutor / Agent Memory 开发者参考</h3>
      <ul>
        <li><b>事件溯源学习者记忆参考架构</b>：直接复用零依赖的 <code>Schema 1.0</code> 契约、BOM/CRLF 字节保留 JSONL 账本与幂等 <code>inbox/outbox</code> 事务模式。</li>
        <li><b>防幻觉错因准入与先修调度</b>：参考 <code>_validate_new_diagnosis_source</code> 模糊证据拦截、<code>heuristic-evidence-0.2</code> 维度门槛与有界 DP 约束调度。</li>
        <li><b>零服务器个人云同步范式</b>：参考单文件 Apps Script V8（<code>Code.gs</code>）如何在无公网 WebHook、无远程 MCP 的前提下连接 Workspace 与 GitHub Actions。</li>
      </ul>
    </td>
  </tr>
</table>

---

## 💬 Day 1 → Day 14：有长期记忆的 AI 私教有什么不一样？

<table>
  <thead>
    <tr>
      <th width="50%">❌ 普通 AI 聊天窗口（第 14 天重开新对话）</th>
      <th width="50%">✅ 接入 Postgrad Study Engine（自动载入画像 + 遗忘曲线）</th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td valign="top">
        <p><b>你</b>：帮我出两道极限复习题。</p>
        <p><b>AI</b>：好的！这里有两道常见极限练习题：1. 求 <code>lim(x→0) (e^x - 1)/x</code>；2. 求 <code>lim(x→∞) (1 + 1/x)^x</code>……</p>
        <p><sub>⚠️ 完全不知道你 4 天前做 <code>sin(x)/x</code> 漏了弧度制条件，也不知道你早已熟练掌握常规等价替换。</sub></p>
      </td>
      <td valign="top">
        <p><b>你</b>：帮我出两道极限复习题。</p>
        <p><b>AI</b>：你的「标准极限闭卷回忆」拟合半衰期仅 <b>2.7 天</b>（今天留存率已降到 30% 以下），且 4 天前在角度单位条件上卡过壳。先闭卷做这道 3 分钟诊断探针：<i>写出 x→0 时 sin(x)/x 的极限及角度单位条件</i>，答完我们再推进相减消去边界。</p>
        <p><sub>✨ 精准衔接上次卡点，区分「独立做出」与「提示后做对」，拒绝虚假掌握。</sub></p>
      </td>
    </tr>
  </tbody>
</table>

---

## 🔌 云端与移动端 AI 接入方案（Gemini / ChatGPT / DSH Go）

同一份 `Schema 1.0` 记忆账本理念，同时覆盖 **Gemini**、**ChatGPT / Codex** 与 **DSH Go 安卓原生插件**——按你的习惯自由选择：

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🌐 方案 A：Gemini 原生全谷歌桥接（零远程 MCP）</h3>
      <p><b>Google Drive 只读镜像 + Gmail 草稿 + Google Apps Script V8 → GitHub Actions</b></p>
      <ul>
        <li>复用原生 Gemini 聊天与 02:00 定时复盘，<b>零付费 LLM API</b></li>
        <li>零易断连第三方远程 GitHub MCP、零 GCP 绑卡、零公网 <code>doPost</code></li>
        <li>内置 Drive v3 原地快写（2–3 秒）、单仓 PAT、本地 Schema 校验与 11 项 Node.js 测试</li>
      </ul>
      <p>👉 <a href="integrations/google-native-bridge/"><b>复制全套桥接代码与提示词 →</b></a></p>
    </td>
    <td width="50%" valign="top">
      <h3>🤖 方案 B：ChatGPT / OpenAI / Codex 直连接入</h3>
      <p><b>ChatGPT（GitHub 连接器 / Scheduled）· Codex CLI → GitHub Actions</b></p>
      <ul>
        <li>直接加载仓库内置 <code>skills/study-tutor/SKILL.md</code>，结构化提交 <code>inbox/&lt;request_id&gt;.json</code> 并核验 <code>outbox</code> 回执</li>
        <li>支持配置每日定时定性复盘任务，串联同题多轮推导并刷新 <code>analysis/learner_context.md</code></li>
        <li>同时支持纯本地 CLI（<code>python -m scripts.study</code>），完全离线运行</li>
      </ul>
      <p>👉 <a href="docs/AI_INTEGRATIONS.md"><b>查看全生态完整对比与接入指南 →</b></a></p>
    </td>
  </tr>
  <tr>
    <td colspan="2" valign="top">
      <h3>📱 方案 D：DSH Go 安卓原生插件「学习搭子 · 背单词/错题本/Anki」（<code>dsh-go-study</code>）</h3>
      <p><b>零配置一键安装 · 纯本机进程内运行（零 MCP 断连、无需 GitHub/定时任务）</b></p>
      <ul>
        <li>面向移动端新手：聊天框自带<b>状态条</b>、<b>「记错题 / 抽查单词」快捷胶囊</b>、长按<b>「记住这段 / 记成错因」</b>菜单与 2 个原生交互面板</li>
        <li>自动跨窗口记住学习画像与常犯错因（空闲自动整理 / 一键整理），内置生词本支持原地标红旗一键换助记</li>
        <li>通过系统文件选择只读导入 <b>AnkiDroid <code>.colpkg</code>（无媒体）或 <code>.tsv</code></b>（严格跳过 <code>Private_Hook</code>），输出次日新词上限建议、总忘词/红旗词并一键复制更新 TSV 导回</li>
      </ul>
      <p>👉 <a href="integrations/dsh-go-plugin/"><b>查看 DSH Go 插件源码与安装指引 →</b></a></p>
    </td>
  </tr>
</table>

---

## 🔁 AnkiDroid + FSRS 词汇闭环套件（只读同步 + 动态控量 + 可选工坊）

不想被“固定每天 25 个新词 + 边背边词穷憋助记”逼到撞墙？仓库提供模块化 **AnkiWeb 云端伴侣脚本**：

<table>
  <tr>
    <td width="50%" valign="top">
      <h3>🧠 只读拉取与 AI 预填助记工坊</h3>
      <p><b><code>sync_anki_vocab.py</code>（严格只读）· <code>anki_vocab_studio.py</code>（可选增量写回）</b></p>
      <ul>
        <li><b>只读遥测同步</b>：<code>sync_anki_vocab.py</code> 使用 <code>upload=False</code> 与 SQLite <code>mode=ro</code>，仅读词义与复习统计，<b>永不读取 <code>Private_Hook</code></b></li>
        <li><b>按需反转制卡流程</b>：配合 <code>anki_vocab_studio.py</code> 可由 AI 预填未见新卡（<code>reps = 0</code>），并对标红旗（<code>flag:1</code>）卡片定向重写后消旗</li>
        <li><b>硬隐私边界</b>：仅通过 1 天自动销毁的私有 Artifact 导出与环境变量压缩补丁回写，私人助记<b>绝不进 Git 历史</b>，绝不覆盖未标红旗的已有钩子</li>
      </ul>
    </td>
    <td width="50%" valign="top">
      <h3>📈 夜间动态控量闭环控制器</h3>
      <p><b><code>anki_adaptive.py</code> · <code>adaptive-new-limit-v1</code> 反馈控制器</b></p>
      <ul>
        <li>每晚自动读取近 3 个活跃日<b>实测单卡/新卡耗时、混合重来率、明日已知到期队列与红旗数</b>，按舒适日均预算在 <code>[0, 15]</code> 间微调次日新卡上限</li>
        <li>平时单日变化限制 <code>±3</code> 防抖动；一旦重来率飙升或到期队列饱和，触发<b>过载熔断一步归 0</b></li>
        <li><b>硬安全底线</b>：仅增量修改单牌组 <code>newLimit</code>，<b>无条件拒绝 <code>full_upload</code></b>，绝不改动 FSRS 权重；写回异常绝不阻塞学习记录入库</li>
      </ul>
    </td>
  </tr>
</table>

👉 [**查看 AnkiWeb 闭环三件套源码与接入指南 →**](integrations/ankiweb-sync/)

---

## 🧩 为什么它比普通聊天记录和传统闪卡更适合深度学习？

| 维度 | 普通 AI 聊天窗口 | 传统闪卡（Anki） | Postgrad Study Engine |
| :--- | :--- | :--- | :--- |
| **长期记忆 (Long-term Memory)** | 散落在几十个窗口，换窗口即失忆 | 只有孤立正反面，无推导上下文 | Append-only Git 账本 + 自动更新 `learner_context.md` |
| **记录与制卡负担** | 手写复盘太耗时，不记全流失 | 手工造助记词穷、新词固定硬灌易撞墙 | 对话顺手 `save_study_record` + 只读同步 / 自适应控量 |
| **间隔重复 (Spaced Repetition)** | 无遗忘追踪，全靠临时想起 | 仅按主观按键排程，不懂卡在哪步 | 区分**独立求解**与**提示完成**，半衰期拟合 + 可选 **FSRS** |
| **数据主权与跨平台** | 锁死在单一平台 | 封闭本地牌组库 | **公开 Core + 私有 Git Vault**，纯文本永久归你 |

---

## 🤖 在 AI Agent 与 XERJ Corpus Hub 中直接检索本仓库

本仓库已收录至 **[XERJ Corpus Hub (`wysking--postgrad-study-engine`)](https://hub.xerj.org/corpus/wysking--postgrad-study-engine)**，并提供根目录 [`llms.txt`](llms.txt) 与精确到 `file:line` 的英文参考文档 [`docs/ARCHITECTURE_REFERENCE.md`](docs/ARCHITECTURE_REFERENCE.md)，方便 AI Coding Agent 直接检索和引用本项目的架构设计：

```sh
# 检索只追加事件账本、幂等 inbox/outbox 与 6 维证据准入设计
xerj ask --corpus wysking--postgrad-study-engine "How do append-only events, idempotent inbox/outbox receipts, and heuristic mastery gates work together?"

# 检索半衰期遗忘曲线 MAP 拟合与可选 py-fsrs 6.3.2 适配器实现
xerj ask --corpus wysking--postgrad-study-engine "How are forgetting-curve half-life MAP fitting and optional py-fsrs 6.3.2 replay implemented?"

# 检索 Google Apps Script V8 无服务器桥接与 AnkiWeb 集成边界
xerj ask --corpus wysking--postgrad-study-engine "How does the Apps Script bridge sync Drive/Gmail with GitHub without a public doPost endpoint?"
```

---

## 📚 文档与架构导航

| 主题 | 入口 |
| :--- | :--- |
| **AI Agent 检索与英文符号索引** | [`llms.txt`](llms.txt) · [Architecture & Protocol Reference (`file:line`)](docs/ARCHITECTURE_REFERENCE.md) · [XERJ Corpus Hub](https://hub.xerj.org/corpus/wysking--postgrad-study-engine) |
| **双生态 AI 接入（Gemini / ChatGPT）** | [双生态接入总览](docs/AI_INTEGRATIONS.md) · [Google 原生桥接源码包](integrations/google-native-bridge/) |
| **AnkiDroid + FSRS 词汇套件** | [AnkiWeb 同步、动态控量与 AI 预填工坊](integrations/ankiweb-sync/) |
| **架构详述与快速上手** | [完整架构与 FAQ](docs/ARCHITECTURE_OVERVIEW.md) · [首次接入指南](docs/GETTING_STARTED.md) · [日常学习与定期复盘](docs/EVERYDAY_LEARNING.md) |
| **遗忘曲线、FSRS 与调度引擎** | [学习模型与 FSRS](docs/LEARNING_MODELS.md) · [全局约束调度器](docs/GLOBAL_SCHEDULER.md) · [v0.5.0 校准报告](docs/CALIBRATION_REPORT_0_5_0.md) |
| **协议契约与社区协作** | [数据契约](docs/DATA_CONTRACTS.md) · [14 份 JSON Schema](schemas/README.md) · [移动请求协议](docs/MOBILE_REQUESTS.md) · [贡献指南](CONTRIBUTING.md) · [CHANGELOG](CHANGELOG.md) |

---

<div align="center">

<sub>双许可按文件区分（<code>MIT AND CC-BY-4.0</code>，非二选一）：Python / JavaScript / Apps Script 源码基于 <a href="LICENSE">MIT</a> 开源 · 文档、协议、Schema 与虚构示例基于 <a href="LICENSE-DOCS-CC-BY-4.0">CC BY 4.0</a> 许可 · 第三方版权与数据边界见 <a href="NOTICE.md">NOTICE.md</a></sub>

</div>
