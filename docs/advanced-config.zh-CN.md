# 高级配置说明

[English](./advanced-config.md)

## 命名会话配置

在 DSH「设置 → CLI 直连 → 会话配置」里勾选用户级 Skills 和 MCP。每个 MCP 默认固定到所选服务；想让不同引擎各用自己的同名服务，才把该项改为「跟随引擎」。设置只保存引用，不填写命令、路径或凭据。插件预设只读。仍有会话引用时不能删除；会话正在运行、保有 CLI 进程或正在关闭时也不能编辑。

新会话先选兼容来源，再在输入框的「会话配置」中选择（移动端在「会话选项和账号」中）。支持：

- 使用 `ANTHROPIC_API_KEY` 和原生历史的 Claude Code。
- 符合[固定 OAuth 条件](./PRD.zh-CN.md)的 Linux AGY 隔离账号。
- 声明了 `skillsDir`（或自定义 `sessionConfigAdapter`）的通用 ACP 引擎插件，按会话暂存选中 Skills 并透传会话级 MCP 服务。

Claude 订阅、Codex 和 DSH 来源仍使用原生默认。重开或切换兼容来源会保留配置；固定服务无法匹配时不启动，不用同名服务顶替。旧配置无需迁移。

已有会话写入原生历史后，在同一菜单切换「原生默认」或其他命名配置。先等当前任务、审批和队列结束。插件会用新配置重启该会话的 CLI，保留账号、历史、模型、权限和未发送的草稿，不改变新会话默认值。不能确认原历史或恢复原选项时，保留原配置。来源已禁用或不再兼容时，请先恢复来源或切换到兼容账号。

Linux AGY 使用命名配置时，每次启动会把选中的技能包临时安装到本次会话的私有目录。修改源文件后重开会话生效，副本不写回。只选择可信且不含秘密的技能包，详见[安装限制](./account-boundaries.zh-CN.md#agy-命名配置与技能)。

「原生默认」沿用 CLI 的配置发现规则。通过固定 OAuth 检查的 Linux AGY 隔离账号还会在启动时补充本机已配置、账号未登记的独立 MCP 命令（绝对路径、无参数、无自定义环境，详见[账号边界](./account-boundaries.zh-CN.md#默认配置与-mcp)）。

命名配置的清单只针对用户级可选 Skills 和 MCP，不是对所有工具的禁用名单；全局提示词、常规设置和权限不在此页编辑。项目配置、项目 Skills、项目 MCP（如 `.mcp.json`）仍由 Claude 按原生规则发现和审批，不需要添加到命名配置。旧会话没有配置标记时沿用原生默认；启用命名配置无需迁移历史或重建原生项目目录。

Claude 命名配置需要已有可读的用户 `settings.json`。如果尚无该文件，请先使用「原生默认」保存一项 Claude 用户设置；插件不会代写权限设置。已有的用户 `CLAUDE.md` 和 `rules/` 继续生效。

## 回到原生终端

对于已被原生历史索引、未归档、可恢复且已释放的兼容会话，侧边栏菜单提供「复制续聊命令（在工作区终端运行）」。在会话的工作目录和对应的原生 CLI 环境中运行。Codex 切换 provider 后可能产生新线程，命令会指向当前原生 ID，并在需要时指定对应 provider。命令不包含凭据；插件临时网关、隔离登录、依赖插件环境覆盖的来源和命名配置会话不提供该快捷方式。

Claude 命名配置会话仍使用本机原生 `projects` 历史。对于已写入历史的会话，可在释放插件侧的 CLI 后，在同一工作目录用能访问相同原生历史且已具备凭据的终端手动执行 `claude --resume <原生会话 ID>`。这读写的是原会话历史，但加载的是终端自身的原生配置，不继承插件的命名清单。不要让两边同时写入同一会话。

各引擎的已测平台、连接源、释放条件及复现步骤见[原生终端续聊验收](./native-resume.zh-CN.md)。

## 在直连 CLI 中使用 DSH 模型

外部引擎普通聊天不需要 DSH 授权。声明了 `dshProtocol` 的外部插件可在新引擎就绪浮层、适配能力弹窗或「设置 → CLI 直连 → 引擎与账号」展开卡片中一键授权使用 DSH 模型源，或由管理员通过 `dshGrants` / `engineModules` [显式授权](../engines/README.md#可选使用-dsh-连接源)。

**手填直连地址只允许同源。** 协议、主机名、端口须与该提供商各模型的实际来源一致。旧设置不会被删除；来源不匹配或无法核实时，受影响的模型会被拦截，不会改走兼容模式。在「管理连接源」中清空手填地址或改回自动即可取消覆盖。需要跨域时先清空手填地址，由管理员按下文配置 `nativeEndpoints` 和 `credentialOrigin`。

新建 **Claude Code、Codex 或 Antigravity CLI (AGY)** 会话时，打开输入框的连接源菜单，选择 **dsh · 提供商**，再用右侧模型菜单选择该提供商下的模型。支持推理等级的模型会在同一菜单中列出可选等级。两轮对话之间可以切换模型，选择随会话保存，工具执行和审批仍由所选 CLI 处理。提供商声明支持图片输入的模型可以接收粘贴或上传的图片，也可以查看 CLI 工具返回的图片。如果会话历史含有图片，请选择支持视觉输入的模型继续。

在「管理连接源」中可按引擎设置默认 DSH 提供商、停用连接源，或按提供商配置路由策略：

- **自动**：优先走 CLI 原生协议，失败时回退到 DSH 转换。
- **直连**：强制原生协议，支持填写自定义 `baseUrl`。
- **转换**：强制走 DSH 兼容适配器。

Claude Code 在非转换模式下还支持切换默认 / Bearer 鉴权方式。新会话沿用该提供商保存的模型、推理等级和适用的标题模型。经 DSH 适配器转换的请求会标记「兼容模式」，展开用户消息的「请求路由」可查看实际使用的提供商、模型和错误状态。DeepSeek 官方 API Key 账户可以在用量面板查看余额。

pi-ai 账户优先使用配置或已安装模型目录声明的协议。选择可识别的 API Key 账户和模型后，Direct Chat 自动检查同源的其他协议端点，验证成功后使用直连；未能确认时使用 DSH 转换。对于 `opencode`、`opencode-go` 等多协议网关，会自动从已安装目录按引擎推导原生协议端点并附带 `x-opencode-session` 请求头，若上游模型拒绝原生路由（如返回 403/404）则自动回退到 DSH 兼容转换。

如果服务商使用特殊路径，可在 Direct Chat 的 `nativeEndpoints` 中指定 SDK 基址。不同 HTTPS 域名共用同一凭据时，在该条目中将 `credentialOrigin` 设为原账户的精确源，例如 `https://gateway.example`。自动发现不会向其他域名转发凭据。Messages 基址后会追加 `/v1/messages`，Responses 基址后会追加 `/responses`。AGY 的 `google-generative-ai` 使用 Gemini SDK 基址（包含 API 版本，例如 `https://generativelanguage.googleapis.com/v1beta`）。省略 `models` 表示该协议适用于此路由的所有兼容模型。多条配置匹配同一个模型和协议时，最后一条生效。修改后重载插件。

```yaml
- id: direct-chat
  name: dsh-direct-chat
  config:
    nativeEndpoints:
      - provider: my-gateway
        protocol: anthropic-messages
        baseURL: https://gateway.example/anthropic
        models: [my-model]
      - provider: my-gateway
        protocol: openai-responses
        baseURL: https://gateway.example/openai/v1
        models: [my-model]
```

AGY 的模型菜单可以单独选择同一提供商的标题模型，默认跟随会话模型。只有识别为受支持版本的标题请求才使用该选项。如果标题含有候选模型不支持的图片，会继续使用会话模型。
