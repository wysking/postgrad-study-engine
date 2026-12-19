# AnkiDroid + FSRS Closed-Loop Vocabulary Engine (`AnkiWeb ↔ Private Vault`)

Let **AnkiDroid (FSRS)** handle high-frequency flashcard scheduling on your phone while a lightweight GitHub Actions loop connects it to your AI tutor and private Git Vault (`Schema 1.0`) — **with zero always-on PC, zero paid LLM API, and strict privacy isolation for personal mnemonics**.

---

## 三件套闭环架构 · Three-Part Closed Loop

| 模块 · Module | 作用 · Role | 安全底线 · Safety Invariant |
| :--- | :--- | :--- |
| **[`sync_anki_vocab.py`](sync_anki_vocab.py)** | 夜间（如 `23:37` & `00:43`，2 天滚动回看）拉取复习统计与顽固易忘词写入 `inbox/anki-*.json` | 仅读 `Word` + `Exam_Meaning` + `revlog`，**永不读取 `Private_Hook`**；同日同点击数幂等防重 |
| **[`anki_adaptive.py`](anki_adaptive.py)** + **[`anki_adaptive.example.json`](anki_adaptive.example.json)** | **全自动动态控量闭环（`adaptive-new-limit-v1`）**：基于近 3 个活跃日实测单卡/新卡耗时、混合重来率、明日到期队列与红旗数，自动在 `[0, 15]` 间平滑调整次日新卡上限（`±3/日` 防抖，过载熔断一步归 `0`） | 仅通过增量同步改单牌组 `deck['newLimit']`，**严禁 `full_upload`**，绝不改 FSRS 权重/间隔；写回异常绝不阻塞学习记录入库 |
| **[`anki_vocab_studio.py`](anki_vocab_studio.py)** | **AI 预填助记 & 红旗重写工坊**：反转传统“边背边憋词”流程——AI 按你已有的个人风格提前预填未见新卡（`reps = 0`）；背词遇到别扭的只需顺手点红旗（`flag:1`，可选搁置卡片当天跳过），下轮自动重写并消旗 | 仅以 1 天自动过期的私有 Actions Artifact 导出样本、通过环境变量压缩补丁回写，**私人助记绝不进 Git 历史**；默认永不覆盖未标红旗的已写钩子 |

---

## 动态控量公式简览 · Adaptive Control Law (`adaptive-new-limit-v1`)

1. **每日剩余时间预算**：
   $$\text{free\_sec} = \max\bigl(0,\; T_{\text{target}} - Q_{\text{due\_tomorrow}} \cdot \bar{t}_{\text{rev}}\bigr),\qquad N_{\text{budget}} = \frac{\text{free\_sec}}{\bar{t}_{\text{new}}}$$
   其中 $\bar{t}_{\text{rev}}$、$\bar{t}_{\text{new}}$ 直接取自你近 3 个活跃日的实测耗时（稀疏数据自动回退保守默认值）。
2. **重来率阻尼与过载熔断**：
   - 混合重来率 $p_{\text{eff}} = 0.5\,p_{\text{latest}} + 0.5\,p_{\text{3d}}$；
   - 顺畅巡航（$p_{\text{eff}} < 6\%$ 且用时轻松）乘 `1.10`；中/重负载（$10\%$ / $16\%$ 以上）乘 `0.75` / `0.45`；
   - **过载熔断**（单日重来率 $\ge 25\%$，或 $p_{\text{eff}} \ge 22\%$，或明日到期 $\ge 35$ 张）直接乘 `0.0`，次日新卡归 `0` 给出一整天消化旧债。
3. **防抖与边界保护**：平时单日变化限制在 `±3` 以内并夹紧在 `[0, 15]`；若红旗未处理词 $\ge 5$ 个，临时封顶 `5` 张；同一学习日只调整一次，确保多次定时巡检绝不重复步进。

---

## 快速接入 · Quick Setup

1. 将 [`sync_anki_vocab.py`](sync_anki_vocab.py)、[`anki_adaptive.py`](anki_adaptive.py) 与 [`anki_vocab_studio.py`](anki_vocab_studio.py) 放入私有 Vault 的 `.github/scripts/`，并将 [`anki_adaptive.example.json`](anki_adaptive.example.json) 复制为 `config/personal/anki_adaptive.json`（修改 `target_deck` 为你的实际牌组名）。
2. 在本地一次性通过官方 `anki` 库 `col.sync_login(email, password, None)` 换取 `ANKI_SYNC_HKEY` 与 `ANKI_SYNC_ENDPOINT`，存入私有 Vault 的 **GitHub Actions Secrets**（不存明文密码）。
3. 手机端 `AnkiDroid` 开启 **自动同步** 与 **FSRS**；养成“背完点一次同步、开背前点一次同步”的习惯，即可无缝接入夜间自动控量与 AI 预填/红旗重写闭环。

---

## 安卓新手零代码尝鲜（无需 GitHub / 无需电脑）

如果你还没有搭建私有 GitHub Vault，也可以先在 **DSH Go** 安卓端使用配套原生插件 **[`dsh-go-study`（学习搭子 · 背单词/错题本/Anki）](../dsh-go-plugin/)**：
- 在手机 AnkiDroid 导出 `.colpkg`（取消勾选媒体）或 `.tsv` 词表，在插件「背单词 · Anki」面板直接选中导入；
- 本机严格只读运行同构 `adaptive-new-limit-v1` 动态控量算法（跳过 `Private_Hook`），挑出总忘词与红旗词，一键重写助记并复制标准 `.tsv` 导回 AnkiDroid 更新；
- 等后续需要每晚全自动无感同步与跨设备云端账本时，再回到本页按上方步骤部署 GitHub Actions 三件套。
