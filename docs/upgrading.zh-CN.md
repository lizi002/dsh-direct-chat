# 升级会话存储

[English](./upgrading.md)

首次升级请先结束旧版 Direct Chat 的任务并关闭共用同一个 `DSH_HOME` 的旧实例。

新版自动将插件会话迁到 `direct-chat/sessions.sqlite`，重开数据库逐条校验元数据与每条消息成功后才移除对应旧 JSON。未通过校验或存在冲突的原件保留，不会被同名会话覆盖。

- 不要并行运行新旧版本或直接降级：旧版本不能读取新库。
- 原生 CLI 和 DSH 的会话、账号、媒体和交接文件不随此迁移搬动。
- Linux 另有一项[旧隔离账号历史升级](./account-boundaries.zh-CN.md)：只处理已登记且能确认布局的独立历史，相关引擎被占用时等待，冲突不自动覆盖。
- 更新插件时请同时更新服务端和客户端，重启 DSH 后刷新已打开的网页。若上传图片时出现 `Unknown action`，先核对运行中的服务端与网页是否为同一版本。

校验与恢复边界详见[会话数据归属](./session-data-ownership.zh-CN.md)。
