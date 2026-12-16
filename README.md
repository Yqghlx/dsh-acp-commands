# dsh-acp-commands

DeepSeek Harness（`@deepseek-ai/dsh`）的 **ACP 面 slash 命令桥接插件**。

## 背景：为什么 ACP 面没有 `/compact`

DSH 的 ACP 面（`@deepseek-ai/dsh-acp`）在官方设计上定位为「仅自动化协议」，
不向 ACP 客户端通告任何 slash 命令——不是只有 `/compact` 缺失，而是全部命令
都不存在（官方 README 与安装树全源码检索双重证实）。`/compact` 等命令真实
存在于 harness 的命令注册表（`@deepseek-ai/dsh-commands`），但只被面向人类的
适配器（DSH 自带 Web/桌面界面）消费。

社区的 ACP 中间人方案（如 Paseo 的 dsh-tui 插件）摸不到 harness 进程内部，
其作者明确承认「`/compact` 在 ACP 上没有通道」。**唯一可行路线是 harness
内插件**——守在命令注册表旁边。本插件填的就是这个空位。

## 功能

- **命令通告**：`session/new` 与 `session/resume` 成功后向客户端发送
  `available_commands_update`，Zed / Orca 等 ACP 客户端的斜杠菜单即刻可用；
- **命令拦截**：prompt 准入后识别斜杠命令行（如 `/compact`），直接在
  harness 命令注册表上执行（不进入模型），结果以消息块回传客户端；
  未命中命令的输入照常发给模型，不吞消息；
- **动态刷新**：监听 harness 的 `commands/change` 事件，命令注册表变化时
  自动刷新所有活跃会话的通告；
- **审计兼容**：命令执行复用注册表的 `command/run` / `command/done` 日志，
  与 DSH 其它界面的命令记录完全同构。

## 配置

```yaml
# 在插件 config 中（见下方挂载示例）
commands:
  enabled: true      # 缺省 true；false = 关闭通告与拦截
  allow: []          # 白名单；空/缺省 = 全部通告
  deny: []           # 黑名单，优先于白名单；只影响"通告"，不影响手动执行
  aliases:           # 别名映射：<别名>: <注册表命令名>
    compact-now: compact
  clientDeny:        # 按客户端隐藏通告（clientInfo.name 小写 → 命令名列表）
    orca:
      - compact
```

> 设计说明：`deny` 只控制「要不要让客户端看到」。真正要禁用一个命令，应从
> harness 侧卸载对应命令插件（如 `@deepseek-ai/dsh-command-compact`）。

### 为什么需要别名（`aliases`）

部分 ACP 客户端的 composer 会对特定命令名做**客户端特判**，agent 通告的
同名命令根本到不了服务端。实测 Orca：分发器按写死名单
`{model, effort, clear, compact}` 无条件拦截命令名（不分 agent 类型），
`compact`/`clear` 随后要求宿主提供 `runConversationCommand` 回调——ACP 型
agent 没有该通道，于是报「/compact is not supported by this chat host」，
而命令菜单却照常显示通告的 `/compact`（菜单与分发器逻辑不一致）。

别名提供一个不在客户端拦截名单里的名字（如 `/compact-now`）：客户端把它
当普通 prompt 放行，桥接侧转发到真正的命令 handler。生命周期日志按用户
实际敲的名字记录。若你的客户端没有这类特判（如 Zed），无需配置别名。

配套的 `clientDeny` 按客户端隐藏注定不可用的原生命令入口（Orca 在 ACP
握手时声明 `clientInfo.name = "orca"`，已实测确认）：上面的配置让 Orca
的菜单只显示 `/compact-now`，Zed 等其它客户端照常显示两者。这只影响
菜单可见性，手动输入未通告的命令仍然照常执行。

## 挂载（acp profile，已实测）

插件以「用户 patch 层」方式挂载，不修改任何官方安装文件。

```yaml
# ~/.dsh/profiles/acp/cordis.patch.yml 追加：
- id: acp
  disabled: true                      # 停用官方 acp 桥接行

- insert:
  - id: acp-commands
    name: dsh-acp-commands            # 本插件（需可从 profile 目录解析）
    inject: [acpAppStartup]           # 与官方 acp 行一致：等 ACP 启动服务
    config:
      # 重要：acp profile 的 bundle 里没有默认模型服务，provider/model
      # 必须显式给出（官方行硬编码 deepseek-official/deepseek-v4-flash，
      # 仅在持有 DeepSeek 官方凭证的部署可用）。写你的实际路由：
      provider: cc-switch-zhipu-glm
      model: glm-5.3-flash
      # 命令过滤与别名（可省略，缺省全量通告、无别名）
      # commands:
      #   enabled: true
      #   allow: []
      #   deny: []
      #   aliases:
      #     compact-now: compact   # Orca 等拦截 /compact 的客户端需要
```

模型路由对应的 API key 通过环境变量提供（如上例为
`CC_SWITCH_DSH_CC_SWITCH_ZHIPU_GLM`，命名规则 `CC_SWITCH_DSH_<provider id 大写>`）。

同时把本包放入 profile 解析范围（任选其一）：

```bash
# 方式 A：软链本仓库到 profile 共享 node_modules（与现有 dsh-mcp-client 软链同模式）
ln -s "/path/to/dsh-acp-commands" ~/.dsh/profiles/node_modules/dsh-acp-commands

# 方式 B：npm 安装（发布后）
cd ~/.dsh/profiles/acp && npm install dsh-acp-commands
```

运行期外部依赖（`@deepseek-ai/dsh-agent`、`@deepseek-ai/dsh-llm`、
`@deepseek-ai/dsh-attachment`、`@deepseek-ai/dsh-mcp-client`、
`@deepseek-ai/dsh-brand`、`@deepseek-ai/schemastery` 等）必须解析到**宿主
运行时的同一份模块实例**。已验证的跨实例安全面：`installModelSelection`
（纯事件监听注册）与 `isImageAdmissionError`（结构化 code 检查，非
instanceof）均不依赖模块身份；cc-switch 环境下宿主与插件本来就走不同副本。

## 本地开发

```bash
npm install        # 安装开发依赖（类型检查 / 构建 / 测试）
npm run check      # tsc --noEmit 严格类型检查
npm test           # 纯函数层单元测试（node:test）
npm run build      # esbuild 打包 → lib/index.js（单文件，含 ACP SDK）
```

### 端到端冒烟测试

```bash
# 需先按上文完成挂载。跳过模型调用（无凭证/离线）：
ACP_SMOKE_SKIP_MODEL=1 node test/acp-smoke.mjs
# 完整验证（含真实模型调用，需 provider 环境变量）：
node test/acp-smoke.mjs
```

覆盖：插件加载 → 命令通告（available_commands_update 含 `/compact`）→
`/compact` 拦截执行（空会话回"No compactable history yet."）→ 普通 prompt
进模型 → 未知命令回退进模型。注意：测试会产生临时会话，结束后可删除
`~/.dsh/sessions/` 下 cwd 含 `dsh-acp-smoke` 的目录。

## 上游同步（重要维护约定）

`src/` 下除 `commands-bridge.ts` 外的 7 个文件 vendor 自
`@deepseek-ai/dsh-acp@0.3.0-rc.3`，**保持逐字节一致**（除标记块）。所有本
插件改动都以 `[acp-commands]` 注释标记，集中在 2 个文件：

| 文件 | 改动 |
|---|---|
| `index.ts` | 注入 `commands`；会话建立/恢复后通告；`commands/change` 刷新 |
| `session.ts` | `publishCommands()` 方法；`prompt()` 命令拦截与结算分支 |

官方升级后同步流程：

```bash
# 1. 找到新版安装树里的 dsh-acp 源码
NEW=<新版 node_modules>/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-acp
# 2. 看上游改了什么
diff -u src/index.ts   "$NEW/src/index.ts"
diff -u src/session.ts "$NEW/src/session.ts"
# 3. 对未改动的 5 个文件直接覆盖；对改动的 2 个文件重放 [acp-commands] 标记块
# 4. npm run check && npm test && npm run build 全绿后重挂
```

## 发布

按官方 CONTRIBUTING 指引，社区插件以独立仓库 + GitHub `dsh-plugin` topic
分发（官方不接受外部 PR，Issue 亦关闭，反馈走 Discussions / Discord）。

## 许可

MIT。包含来自 `@deepseek-ai/dsh-acp`（MIT，© DeepSeek）的衍生代码。
