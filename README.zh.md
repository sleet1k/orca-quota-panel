# Quota Panel

[English](README.md) | [Русский](README.ru.md) | 简体中文

![Orca 的 Quota Panel](assets/cover.png)

用于 [Orca](https://orca.com) 的独立右侧边栏面板，同时监控 [OpenRouter](https://openrouter.ai) 的每日免费请求额度 (RPD)
以及付费账户的 USD 余额、实时消费速率和可用天数 — **无需配置机器人或代理即可使用**。

## 截图

![OpenRouter Quota 面板（中文）](assets/preview-zh.png)

## 功能

- **剩余请求数 (rpd)** — 显示当前 UTC 日的 `remaining / limit`，配有剩余额度进度条、阈值刻度线以及
  距每日 00:00 UTC 重置的实时倒计时（悬停可查看**本地时区**的重置时间）。
- **三种模式 + 自动** — **极速**、**均衡** 和 **省流**，以及 **自动**（按剩余额度阈值选择模式）。
  顶部还显示当前版本徽章（`v1.4.0`）。
- **Orca 底部状态栏组件（可自定义）** — 紧凑的状态栏指示器（免费额度显示 `OR 900/1k` 或 `OR 524/1k · 4.2/m`，付费密钥显示 `OR $1.42 · $42.60`，未配置显示 `OR —`），按模式着色（极速绿/均衡琥珀/省流红），支持 7 种显示格式（`自动`、`RPD`、`%`、`进度条`、`消费 $`、`余额 $`、`RPD + $`）、`OR` 前缀与实时速率开关、显示开关、点击操作切换（**打开面板并刷新** 或 **仅刷新**，对应 `Quota Panel: Open Panel` / `Quota Panel: Refresh Quota` 命令）、本地化悬停提示与 60 秒后台轮询。
- **统计 (Tier 1 + Tier 2)** — 可折叠的 **统计** 分区，支持手动刷新，每个 KPI 卡片、Token/成本标签、模型/提供商区块和时序柱状图均配有即时 `ⓘ` 提示，同时兼顾免费层级（`$0.00`）与付费余额分析：
  - **Tier 1（开箱即用，无需 Management Key）** — 子标题栏内置 **`请求 (RPD)` | `消费 ($)`** 双模式切换（持久化到 `localStorage`，免费密钥自动默认 `请求 (RPD)`，月消费 >= `$1.00` 自动默认 `消费 ($)`）：
    - **`请求 (RPD)`**：实时**速率**（`req/min`、`req/s`、相对 `rpmCap` 进度条）、**小时消耗**（`req/h` + 今日峰值 RPM）、**安全速率**（至 00:00 UTC 重置前）以及**预测**，底部保留紧凑的 USD 消费摘要。
    - **`消费 ($)`**：4 个 USD KPI 卡片——**今日**（`usage_daily` + 实时 `~$X.XX/小时` 速率）、**本周**（`usage_weekly` + UTC 本周日均消费）、**本月**（`usage_monthly` + 历史总计）和**密钥限额 / 余额可用天数**（`$remaining / $limit` 进度条与可用天数，或账户余额可用天数，或`无限额`），底部保留实时 RPD 状态摘要。
  - **Tier 2（可选 Management Key）** — 在 `openrouter.ai/settings/management-keys` 创建 **Access level: Read only** 的 Management Key 并粘贴到 **API 密钥** 分区。作为纵深防御，本插件同时强制执行**严格的只读白名单**（仅限 `GET /api/v1/credits`、`GET /api/v1/activity`、`GET /api/v1/analytics/meta` 与 `POST /api/v1/analytics/query`），AES-256-GCM 静态加密，绝不导出到 `key.txt`。包含 **`30分 | 1时 | 6时 | 24时 | 48时 | 7天 | 30天`** 时间范围选择条（持久化到 `localStorage`，并在 `/analytics/query` 不可用时自动回退到 `/api/v1/activity`）、**`请求 | Token | USD`** 切换条、4 个 KPI 卡片（含**余额 / 消费**及 `~X 天`）、Token 明细条与**成本效率标签**（`$/请求` 与 `$/1M tok`）、Top-8 模型与 Top-5 提供商，以及分钟/小时/每日 SVG 柱状图。
- **设置弹窗（阈值与状态栏）** — 双标签页设置：**阈值**（可视化 3 区间编辑器、滑块与数字输入框、**恢复默认** 和 **保存阈值**）与 **状态栏**（深色实时状态栏迷你预览、7 种显示格式按钮、显示/前缀/速率开关与点击操作切换，实时生效无需重启）。
- **内置快捷链接与获取密钥按钮** — 在 **API 密钥** 分区提供 **获取密钥 ↗** 快捷按钮，在面板底部提供快捷链接栏（`OpenRouter ↗`、`余额 ↗`、`API 密钥 ↗`、`管理密钥 ↗`），以及非侵入式定期弹出且可永久关闭的 **★ 在 GitHub 点赞 ↗** 提示。
- **API 密钥（API 密钥 + 管理密钥 + 跨安装加密保险库）** — 统一的可折叠 **API 密钥** 分区，标题栏显示 `API ●` / `Mgmt ●` 状态徽章：
  - **OpenRouter API 密钥**（或 `key.txt`）以 AES-256-GCM 静态加密，需输入本地 PIN（仅存 SHA-256 哈希）查看，支持一键复制、30 秒自动隐藏、**更换** 与 **解绑**。
  - **管理密钥**（`orMgmtKeyEnc`，AES-256-GCM）支持行内 **显示密钥**（共用同一 PIN 验证与 30 秒自动隐藏）、**更换** 与 **解绑**。
  - **跨安装加密保险库**（`~/.orca/quota-panel/vault.enc`）— 在重装或切换 `local.quota-panel` / `sleet1k.quota-panel` 时自动备份与恢复加密密钥及 PIN。
- **技能（安装与 `config.json`）** — 统一的可折叠 **技能** 分区（标题栏显示 `✓ 已安装` 徽章）：
  - **安装与目标** — 一键安装到所有 Orca 机器人（`~/.orca/bots/*/skills/quota-aware-planning`）及 OpenCode 全局镜像目录（`~/.config/opencode/skills/quota-aware-planning`，保留已有配置、密钥与模式文件），显示目标状态（`机器人: X/Y`、`OpenCode`）、一键同步及卸载。
  - **技能配置 (`config.json`)** — 紧凑的 2×2 数值表单（`cronMinutes`、`maxWorkers`、`perWorkerRpm`、`rpmCap`）以及 `defaultEffort`、`timezone` 和 `workWindowHours`，附带即时提示气泡。保存后会通过 Orca CLI 创建或更新名为 `Quota review` 的机器人自动化任务。
- **日志** — 可折叠的持久化日志视图，按级别着色（`info` / `warn` / `error`），提供复制、清除按钮
  及自动滚动。
- **三种语言** — 支持英语、俄语和中文，按本地环境自动检测，并可在顶部下拉菜单一键切换（重启后保持）。

## 安装

### 市场一键安装（推荐）

点击 [onorca.dev/plugins/sleet1k/orca-quota-panel](https://onorca.dev/plugins/sleet1k/orca-quota-panel) 上的 **Open in Orca** — 或在 Orca 中打开 **设置 → 插件 → Community**，搜索 **`Quota Panel`** 并点击 **Install**（按提示批准授权）。

### 备选方式（Git URL）

在 Orca 中：**设置 → 插件 → 添加插件 → 从 Git URL** → 粘贴：

```
https://github.com/sleet1k/orca-quota-panel.git
```

首次运行时 Orca 会请求授权（插件会运行一个小型 worker 并存储自己的数据），之后 **Quota Panel** 会出现在右侧边栏。

## 快速开始（独立运行 — 无需机器人或代理）

1. 在 Orca 右侧边栏打开 **Quota Panel**。
2. 展开 **API 密钥**，粘贴任意 OpenRouter API 密钥（`sk-or-v1-...`，免费或付费均可），点击 **保存** — 实时 RPD/RPM 与 USD 消费数据将立即显示。
3. *（可选）* 在 **API 密钥** 中添加 OpenRouter Management Key，解锁 30 天模型与提供商分析。
4. *（可选 — 仅适用于 Orca 机器人 / OpenCode 用户）* 仅当需要 AI 代理自动读取配额并控制并发工作器时才需要展开 **技能（可选）**；普通用户可完全忽略此部分。

## 数据与隐私

- API 密钥在插件存储中以 AES-256-GCM 静态加密（使用本机派生密钥），同时导出为 `key.txt` 供 bash
  技能读取，且**绝不**提交到仓库。
- 查看密钥受本地 PIN 保护（仅保存其 SHA-256 哈希）；显示的密钥为只读，30 秒后或折叠分区时自动隐藏。
- 阈值、语言选择、自动化 ID 及近期日志保存在插件存储中，重启后仍然保留。

## 开发

```sh
orca plugin validate .        # 校验清单与资源
orca plugin check .           # 每个场景渲染一次面板
orca plugin dev watch .       # 将文件夹加载到 Orca 并实时重载（Ctrl-C 卸载）
```

面板是单个 `src/panel.html`（HTML/CSS/JS，无需构建）。worker 是 `src/worker.ts`；
`src/protocol.ts` 定义两者之间的请求契约，`skill/quota-aware-planning/` 包含内置技能。Orca 在加载时
转译 worker。

## 更新日志

参见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

[MIT](LICENSE)。
