# NBA BAO5 实验分支周度对比报告归档库

本目录永久存档每次周度复盘时 **四个核心测试分支（Plan A / Plan B / Plan C / Plan D）** 与 **融合分支（Combo ABC / Current Fused Main）** 的同口径横向对比数据及各分支独立周报，方便跨周回溯每个分支的选阵得失、预测误差走势与机制优劣。

---

## 一、常驻跟踪分支台账

| 分支代号 | Git 分支引用 | 基准 Commit | 核心机制摘要 |
|---|---|---|---|
| **Plan A** | `exp/plan-a-replacement-floor` | `1fbd422` | 替补分钟弹性 `0.65`（上限 `1.18`）、排除 Probable 触发、关闭单边 `近六场均分×1.02` 保底下限；无跨位置球权加成 |
| **Plan B** | `exp/plan-b-dnp-b2b-guard` | `a7ab61a` | 低分钟轮换风险门槛 `16m`、背靠背系数 `b2bFactor (0.95)`、首发替补过滤修正 |
| **Plan C** | `exp/plan-c-mode-selector` | `c054d3b` | `selectAutoMode` 改为实际得分与稳定性综合效用选模，温和化 `crowdFocus` 五项权重 |
| **Plan D** | `exp/plan-d-legacy-main` | `395319c` | 11 月下旬旧版主干基线对照（旧替补弹性、旧 `1.02×` 保底、旧 MAPE 选模） |
| **Combo ABC** | `exp/combo-abc` | `6558e75` | `Plan A+B+C` 融合 + 核心回归稀释 + 按主力产出比缩放的跨位置球权转移 + 挂 Q 出战率推断（保留 `≤20` 能 `+8%` 加权） |
| **Current Main** | `origin/main` | `adc1eb2+` | 现网融合主干（在 `Combo ABC` 基础上移除 `≤20` 能 `+8%` 双重性价比加权，新增 `≤15` 能边缘底薪 `-5%~-11%` 防爆雷折扣） |

---

## 二、历次周报归档索引与跨期积分追踪

| 期次 / 归档日期 | 覆盖窗口（比赛日数） | Plan A | Plan B | Plan C | Plan D | Combo ABC | Current Main | 当期胜出分支与核心结论 | 报告链接 |
|---|---|---:|---:|---:|---:|---:|---:|---|---|
| **基线期（12-06）** | `11-23 — 12-06`（13日） | 1,935.6 | 2,015.5 | 1,959.0 | 1,997.6 | 2,126.6 | **2,139.1** | **Current Main / Combo ABC** 大幅领先单点分支 `+111~+203` 分 | [`2026-12-06-weekly-branch-report.md`](2026-12-06-weekly-branch-report.md) |
| **2026-12-13 周报** | `12-07 — 12-13`（6日） | **990.7** | 987.4 | 978.0 | 987.4 | 958.5 | 918.5 | **Plan A** 单周总分第 1、**Current Main** 逐人 MAE 第 1（`7.161`）；定位 `usageFactor` 蓝领加分偏高，继续观察一周 | [`2026-12-13-weekly-branch-report.md`](2026-12-13-weekly-branch-report.md) / [`.json`](2026-12-13-weekly-branch-report.json) |
| **累计（截至 12-13）** | `11-23 — 12-13`（19日） | 2,926.3 | 3,002.9 | 2,937.0 | 2,985.0 | **3,085.1** | **3,057.6** | **Combo ABC（均 162.4）与 Current Main（均 160.9）** 稳居长周期前二 | — |

---

## 三、每周归档规范（与 Handoff 联动）

每次执行周度复盘（默认每周一）时，除更新主复盘报告与 `model-iteration-log.md` 外，**必须在本目录新增当周归档文件**：

1. **命名格式：** `YYYY-MM-DD-weekly-branch-report.md` 及结构化数据 `YYYY-MM-DD-weekly-branch-report.json`。
2. **必备内容：**
   - 全分支当周与历史累计横向总表（五人阵容总分、日均分、模拟全站平均排名、Top50/Top100 次数、`<12` 分踩雷人次、全周与留出段逐球员 `MAE / RMSE / Bias`）；
   - **每个分支的独立周度总结卡片**（核心机制、当周指标、留出五位置 `C/PF/SF/SG/PG` 误差、当周每日完整五人选阵名单与预计/实际得分明细、当周优劣势评语）；
   - 更新本 `README.md` 第二节的跨期追踪总表，追加最新一期与最新累计行。
