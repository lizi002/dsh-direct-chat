# 外部 ACP 引擎 DSH 插件模板

复制本目录为独立仓库，修改 `package.json` 的包名、`cordis.patch.yml` 中的命令与参数，并构建 `dist/index.mjs`：

```bash
npm install --save-dev /absolute/path/to/direct-chat typescript @types/node
npm run build
```

发布到 GitHub（或保留在本地目录）后，用户即可在 DSH 插件页或 CLI 直接填路径 / GitHub 地址安装：

```bash
dsh plugin --profile web add /path/to/your-acp-plugin
# 或直接安装 GitHub 仓库：
dsh plugin --profile web add github:your-org/dsh-direct-chat-my-acp
```

`createAcpEngine` 默认已开启 ACP 能力自动协商（`fork`、`session/load` 历史回放、`session/list` 本机历史发现、本地归档、搜索/抓取/命令执行与用量归一化以及旧版 `models`/`modes` 兼容）；若目标 CLI 支持从指定目录读取 Skills，也可配置 `skillsDir` 接入命名会话配置。轻量定制可使用 `transformToolUpdate`、`transformUserText`、`autoApprovePermission`、`transformStartupError`；若需在标准 ACP 上叠加专有选项、插话或段级用量适配，可参考内置 [engines/agy/acp-adapter.mts](../../engines/agy/acp-adapter.mts) 基于 `startAcpSession` / `createReplayAccumulator` / `normalizeAcpTurnUsage` 扩展。插件加载后，Direct Chat 右下角浮层会显示加载进度、就绪状态与「查看适配情况」入口（点击弹窗展开 2 列 `✓ / —` 适配能力清单）。如果该 CLI 支持通过自定义 `baseURL + apiKey` 使用 DSH 模型源，只需在 `createAcpEngine` 中声明 `dshProtocol`（必要时通过 `env(context)` 映射非标准配置），用户即可在浮层、适配能力弹窗或 **Direct Chat 设置 → 引擎与账号** 中一键点击 **「允许使用 DSH 模型源」**。

如需给该引擎附带自定义前端 UI，可在同一插件包里声明 `dsh.client` 并向 Direct Chat 的公开插槽（`dsh-direct-chat/ui-slots`）注册组件：

- `direct-chat.message.actions`
- `direct-chat.tool.card`
- `direct-chat.composer.actions`
- `direct-chat.settings.engine`
