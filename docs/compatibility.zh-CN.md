# Direct Chat 与 DSH 版本对应表

先用 `dsh --version` 核对**实际启动插件的宿主**。不同 RC 不互相推定兼容，桌面版内置的 DSH 也不一定等于命令行版本。

| Direct Chat | 适配 DSH（精确版本） | 发布状态 | 验证范围 |
| --- | --- | --- | --- |
| `0.2.0-rc.2` | `>=0.4.0-rc.1 <=0.4.0-rc.2` | 本地升级候选 | Linux 通过：`build:server`、`build:ui`（`ui/client.js` 严格保留 9 个宿主外部依赖）、`npm run check`（含 `check:migration` 与三项严格 TS 检查）、`npm test`（1,867 项：1,854 通过 / 13 跳过 / 0 失败）、Playwright 浏览器测试（39/39 通过：`session-panel-layout.browser.ts`、`isolated-mcp.browser.ts`、`shared-assets-settings.browser.ts`）、`npm pack --dry-run`（243 个文件，1.0 MB，解包 4.6 MB）；覆盖多目录工作区/原生代码与 PDF 缩放/辅助模型适配、放宽 CLI/Web 历史自动合并、冷态 peer 修复、隔离账号显式 MCP 管理、跨引擎 MCP 跳过与一键安装、`/mcp` 闭环、普通文件流式上传、触发即开独立旁问便签 `/btw`（含流式智能吸底滚动）、复用原生 `QuotePreview` 的划词/输入框/气泡引用、原生控制台对齐的 `SessionPanel`/`SessionPanelToggle`（闲置 28×28px 切换按钮免疫宿主按钮样式、工作区环境与编辑、多目录不可用检测、Worktree/本地改动统计、就地会话配置菜单与改版管理弹窗、协作内联回传、仅追踪真实后台任务的轻量输出抽屉 `PanelJobDrawer` 与去重 Hover 卡片）、会话切换防闪（LRU 快照缓存、冷切换短留帧 SSE 预拉移交、热切换重连宽限防灰闪、插件级面板控制器与右侧栏目标原子切换）、长思考 `agent_thought_chunk` 前后端合并与 SSE 首帧豁免/8 MiB 突发宽容、插话快照去重、90 秒静默挂起提示与一键停止/强制重连（`POST /reconnect { force: true }`）、AGY 官方 `agy login --status` 与纯元数据登录探测（移除 `secret-tool` 与令牌字段值读取）、AGY 历史后台任务对账、工作区右键菜单 O(1) 探测、协作 peer 与待确认目标改名实时同步、CLI 会话名单一真相源（Fork 即时写回原生与 `pendingNativeTitle` 轮次完成自动补写并清理本地覆盖）以及会话回传可靠性与交互完善（桌宠快捷卡片透传自动回传偏好、冷会话按需加载、失败状态持久化与显式报错不吞错、`待自动回传 / 自动回传失败 / 已自动回传 / 已中断 · 未回传` 状态展示与运行中一键切换自动回传）；桌面端与 Windows/macOS 待验（另 `ui/native-message-handoff.browser.ts` 为早期旧 mock 未纳入本轮） |
| `0.2.0-rc.1` | `0.3.0-rc.4` | 候选发布包 | Linux 干净检出通过：服务端/UI 可复现构建、严格 TS 检查、`npm test`（1,696 项，1,683 通过 / 13 跳过 / 0 失败）、`release-upgrade.mts`（`611f8af` → SQLite）、6 项隔离浏览器冒烟（`--session-groups`、`--message-handoff`、`--native-message-handoff`、`--sidebar-terminal`、`--turn-footer`、`--terminal-resume`）及 `shared-assets-settings.browser.ts`（31/31）；桌面窗口、真实外部供应商与 Windows/macOS 待验 |
| `0.2.0-pre.6` | `0.3.0-rc.4` | 本地预览包，未发布 | Linux 依赖对齐、服务端/UI 补丁构建、严格 TS 检查与全量自动化测试通过；实机 DSH `0.3.0-rc.4` 宿主、桌面端与 Windows/macOS 待验 |
| `0.2.0-pre.5` | `0.3.0-rc.3` | 本地预览包，未发布 | [Windows Web 和隔离桌面宿主](windows-preview.zh-CN.md) 新建 AGY 会话可从外部 CLI 续聊。旧会话仍有限制。桌面窗口、真实模型与其他平台待验 |
| `0.2.0-pre.4` | `0.3.0-rc.3` | 本地预览包，未发布 | [Windows Web](windows-preview.zh-CN.md) 三种真实 CLI 通过本机模拟服务续聊。桌面宿主部分通过，AGY 从外部终端接手会超时。桌面窗口、真实模型和其他平台待验 |
| `0.2.0-pre.3` | `0.3.0-rc.3` | 本地预览包，未发布 | Linux Web；[Windows Web 隔离试装](windows-preview.zh-CN.md)（模拟 CLI）；Windows 真实 CLI、macOS、桌面版待验 |
| `0.2.0-pre.2` | `0.2.2-rc.5` | 本地预览包 | Linux Web 试装；Windows、macOS 待验 |
| `0.2.0-pre.1` | `0.2.2-rc.5` | 本地预览包 | Linux Web 试装；Windows、macOS 待验 |
| `0.1.0` | 未记录 | 历史开发版本 | 不追认兼容范围 |

`rc.2` 兼容 DSH `0.4.0-rc.1` – `0.4.0-rc.2`（`>=0.4.0-rc.1 <=0.4.0-rc.2`，构建依赖对齐 `0.4.0-rc.2`），包含跨会话非阻塞确认卡片、统一「协作条」（状态/跳转/12,000 码元上限一键回传/断开协作并撤销免 `@` 读取）、协作 peer 持久化（`workspace-state/chat-peers.json`，重启后可重新绑定，归档/删除或断开时清理）与协作标题实时同步、CLI 会话名单一真相源（Fork 即时写回原生 CLI，延迟落盘引擎记录 `pendingNativeTitle` 并在轮次完成后自动补写、清除 `preferences.title` 覆盖）、CLI 目标默认关闭的单次「自动回传」（每笔 `deliveryId` 最多回传原会话一次、桌宠快捷卡片透传自动回传偏好、冷目标经 `withLoaded` 按需加载并按 `updatedAt` 去重、源会话忙时等待、跳过中断/错误/限流回复且不消耗 `deliveryId`、非 busy 异常持久化 `autoReturnError` 并保留手动回传重试与显式报错、协作条与会话面板完整显示 `待自动回传 / 自动回传失败 / 已自动回传 / 已中断 · 未回传` 及运行中/待回传阶段一键切换自动回传）、工具 diff/output 预览、多目录工作区环境、原生代码查看器与 PDF 缩放控件、宿主 `auxiliaryModel` 适配、放宽 CLI/Web 历史自动合并与一键「同步为 CLI」、冷态 peer 加载修复、隔离账号显式 MCP 管理、跨引擎 MCP 优雅跳过与一键宿主安装、`/mcp` 闭环（含临时只读配置与一键重连）、普通文件流式上传（解除 8 MiB 内联限制）、触发即开独立旁问便签 `/btw`（SSE 增量输出、流式智能吸底滚动、专属小输入框、多轮保留、`Esc` 折叠防误触与 Codex 轻量推理档位）、复用原生 `QuotePreview` 与胶囊样式的划词/输入框/用户气泡引用、原生控制台对齐的 `SessionPanel`/`SessionPanelToggle`（含流光灵动岛、右边缘对齐滚动条、跨会话稳定切换、工作区环境与编辑入口、多目录不可用检测、Git 分支/Worktree 与本地改动统计、就地「会话配置」菜单含内置原生默认与改版管理弹窗（支持直接「使用」、全引擎 MCP 静默显示与缺项 `仅 …` 标注、卡片 Skills/MCP 限 5 项折叠以及编辑态多列限高网格/Skill 搜索/全选清空）、协作内联回传、仅追踪真实后台任务的轻量输出抽屉 `PanelJobDrawer` 与去重 Hover 卡片以及闲置 28×28px 切换按钮免疫宿主按钮样式）、会话切换防闪（LRU 会话快照缓存、冷切换短留帧 SSE 预拉移交、热切换重连宽限防灰闪、插件级面板控制器及右侧栏目标原子切换）、SSE 长思考与插话可靠性（服务端与前端合并连续 `agent_thought_chunk`、首帧快照豁免 2 MiB 背压驱逐、8 MiB 多帧突发宽容、插话去重冗余全量快照）、90 秒静默挂起检测与一键「停止 / 停止并重连」（`POST /reconnect { force: true }`，保障单写者并暂停排队）、AGY 登录状态探测迁移至官方 `agy login --status` 与纯元数据回退（移除 `secret-tool` 及令牌字段值读取，仅检查结构键存在性与过期时间）、AGY 历史后台任务对账（`transcriptVersion` 升至 13）以及工作区/目录右键菜单 O(1) 探测（`HEAD .../download-dir?probe=exists`，避免全目录预遍历超时与 413 误禁「在文件管理器中显示」）。

`rc.1` 在 `pre.6` 基础上精简了右下角新引擎加载浮层（改为简洁就绪卡片 + 一键授权 DSH 模型源 + 按需打开「查看适配情况」弹窗），重写中英文 `README` 首屏并将升级说明与高级配置迁入 `docs/`，补充本机 CLI / API Key / DSH 模型源使用边界与 Lobe Icons / 商标非隶属声明，并补齐 Linux DSH `0.3.0-rc.4` 实机验收与离线打包验证。

`pre.6` 适配 DSH `0.3.0-rc.4`，拆分内置引擎为独立可开关子插件并新增 Cordis `directChat` 动态注册服务、通用 ACP 引擎工厂（`dsh-direct-chat/acp`，含 `skillsDir` 命名配置、规范通用工具/搜索/抓取/用量归一化）、4 个公开前端 UI 插槽（`dsh-direct-chat/ui-slots`）、统一模型菜单速度档位（如 Codex/Claude Fast）、对齐 DSH 原生的底部统计与冷会话配额展示、2 列 `✓ / —` 适配能力弹窗与右下角新引擎加载打勾浮层（支持一键授权 DSH 模型源）、进入会话后台自动加载模型（含断连空闲释放修复）、CLI 分叉显式恢复（`adopt-native`）与崩溃前缀自愈、AGY 搜索摘要与结果预览、发送消息乐观上屏及终端关闭优化。

`pre.5` 为桌面宿主的 AGY 会话保存插件自带 MCP 服务所需的 Electron 启动模式。不会批量改写旧会话或修改系统环境。

`pre.4` 修复 Windows 手动合并历史时长备份路径导致的 SQLite 快照失败，以及 AGY 子代理快速完成后正文未推送到已打开页面的问题。

`pre.3` 更新宿主鉴权、原生会话读取与发送、侧栏、后台任务、只读差异和终端/文档预览。仍使用 DSH `0.2.2-rc.5` 时请保留 `pre.2`，不要豁免版本检查。

`pre.2` 参考 lizi002 的 [PR #5](https://github.com/lizi002/dsh-direct-chat/pull/5)，适配当前 TypeScript 实现：修复 AGY 插话等待、停止和队列重复发送，按引擎事件刷新子代理并显示本次运行时长。各引擎在等待插话确认时仍可审批、答题或停止；结果不明时暂停相关队列。修复 Codex 已完成但仍等待启动回执的问题。

## 版本规则

- `package.json` 的 `name` 保持 `dsh-direct-chat`，`version` 是插件自己的版本。每次分发新包递增版本，例如 `0.2.0-pre.1` → `0.2.0-pre.2` → `0.2.0-rc.1` → `0.2.0`。不复用同名同版本的压缩包。
- `engines.dsh` 声明目标宿主。DSH `0.2.2-rc.5` 的插件管理器会检查该字段；旧宿主未必识别。不要跳过版本检查或授权豁免。升级 DSH 前先查对应行，没有匹配版本就先保留原组合。
- 每个分发版本新增一行，保留历史记录。同步更新两个 README、锁文件和 DSH 构建依赖。适配新宿主时重新验证插件加载、前端补丁、原生会话和直连会话，再声明支持。

## 本地打包

在已安装开发依赖的插件仓库中执行：

```sh
npm run build:server
npm run build:ui
npm test
mkdir -p dist
npm pack --ignore-scripts --pack-destination dist
```

`private: true` 保留。`npm pack` 只生成本地 `.tgz`，不会发布、打 Git 标签或更新正在运行的实例。用空白测试环境安装实际压缩包，检查不匹配的测试包会被拒绝。正式发布前还要在干净检出中按 AGENTS.md 做 `--release --require-clean` 浏览器及升级验证；工作区试装不能代替这一步。
