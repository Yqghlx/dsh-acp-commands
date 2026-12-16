/**
 * 命令桥接的纯逻辑层：命令通告映射、allow/deny 过滤、命令行识别。
 *
 * 本模块刻意保持零运行时依赖（宿主包一律 `import type`），原因有二：
 * 1. 纯函数便于单元测试，不需要启动任何宿主运行时；
 * 2. 避免在类型检查之外引入对宿主包的构建期绑定，降低升级时的耦合面。
 *
 * @module dsh-acp-commands/commands-bridge
 */

import type { AvailableCommand } from '@agentclientprotocol/sdk'
import type { CommandDescriptor } from '@deepseek-ai/dsh-commands'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

/** 命令桥接配置（来自插件 Config 的 `commands` 块）。 */
export interface AcpCommandsConfig {
  /** 是否启用命令通告与拦截；缺省按启用处理。 */
  enabled?: boolean
  /**
   * 命令名白名单。空数组或缺省 = 通告注册表中的全部命令；
   * 填写后只通告名单内的命令。
   */
  allow?: string[]
  /** 命令名黑名单，优先级高于白名单；被排除的命令不做通告。 */
  deny?: string[]
}

/** 解析完成、可直接使用的过滤规则。 */
export interface CommandsFilter {
  /** 是否启用命令桥接。 */
  readonly enabled: boolean
  /** 白名单；`undefined` 表示不过滤。 */
  readonly allow: readonly string[] | undefined
  /** 黑名单；`undefined` 表示不过滤。 */
  readonly deny: readonly string[] | undefined
}

/**
 * 把用户配置规范化为可执行过滤规则。
 *
 * 为什么在这里做默认值收敛而不是依赖 schemastery 的 `.default()`：
 * allow/deny 三个字段之间的语义（黑名单压过白名单、空数组等价于缺省）
 * 属于桥接层业务约定，集中在一处纯函数里便于测试与文档对齐。
 *
 * @param config - 插件配置里的 `commands` 块，可为 undefined。
 * @returns 规范化后的过滤规则。
 */
export function resolveCommandsFilter(config: AcpCommandsConfig | undefined): CommandsFilter {
  const allow = normalizeList(config?.allow)
  const deny = normalizeList(config?.deny)
  return {
    // `enabled: false` 是唯一的关闭方式；缺省字段一律视为启用，
    // 这样升级安装后无需改配置即可获得命令通告。
    enabled: config?.enabled !== false,
    allow,
    deny,
  }
}

/** 把字符串数组收敛为"undefined 表示未提供"的形态；空数组等价于未提供。 */
function normalizeList(value: readonly string[] | undefined): readonly string[] | undefined {
  if (value === undefined || value.length === 0) return undefined
  return value
}

/**
 * 判断单个命令是否应当对外通告。
 *
 * 注意职责边界：过滤只作用于"通告"，不作用于"拦截执行"——用户手动输入
 * 一条未通告的命令仍然会被执行。这是刻意设计：allow/deny 表达的是
 * "要不要让客户端看到"，而不是"要不要禁用"（真正要禁用应从 harness 侧
 * 卸载对应命令插件）。
 *
 * @param filter - 规范化后的过滤规则。
 * @param name - 命令名（不含斜杠）。
 * @returns 是否通告。
 */
export function isCommandAdvertised(filter: CommandsFilter, name: string): boolean {
  if (!filter.enabled) return false
  if (filter.deny?.includes(name) === true) return false
  if (filter.allow !== undefined && !filter.allow.includes(name)) return false
  return true
}

/** 命令注册表的窄接口：只声明桥接用到的能力，便于测试注入与未来适配。 */
export interface CommandListSource {
  /** 按名排序返回某 agent 生效的命令描述符。 */
  list(agent: Agent): readonly CommandDescriptor[]
}

/**
 * 把 harness 命令注册表映射为 ACP 的命令通告列表。
 *
 * 映射关系与 ACP v1 规范一一对应：
 * - `CommandDescriptor.name` → `AvailableCommand.name`
 * - `CommandDescriptor.description` → `AvailableCommand.description`
 * - `CommandDescriptor.input.hint` → `AvailableCommand.input.hint`
 *
 * 设计取舍：声明了 `input.attachments` 的命令**照常通告**。ACP 的命令
 * 输入提示只有纯文本 hint，客户端不会为命令提供附件输入，而附件型命令
 * 以空附件调用在注册表侧是完全合法的（`execute` 只在"带了附件但命令
 * 未声明"时报错）。因此通告它们不会产生无法兑现的 UI 承诺；如果某个
 * 附件型命令在 ACP 场景下没有意义，用配置的 `deny` 列表排除即可。
 *
 * @param commands - harness 命令注册表（`ctx.commands`）。
 * @param agent - 接收通告的会话 agent（决定 scoped 层的生效视图）。
 * @param filter - 规范化后的过滤规则。
 * @returns 可直接放入 `available_commands_update` 的命令数组。
 */
export function buildAvailableCommands(
  commands: CommandListSource,
  agent: Agent,
  filter: CommandsFilter,
): AvailableCommand[] {
  if (!filter.enabled) return []
  const advertised: AvailableCommand[] = []
  for (const descriptor of commands.list(agent)) {
    if (!isCommandAdvertised(filter, descriptor.name)) continue
    advertised.push({
      name: descriptor.name,
      description: descriptor.description,
      // ACP 允许 input 为 null；仅在命令真的声明了输入提示时携带，
      // 避免给客户端渲染空的输入框。
      ...descriptor.input === undefined
        ? {}
        : { input: { hint: descriptor.input.hint } },
    })
  }
  return advertised
}

/**
 * 从准入后的用户内容中提取"单行纯文本"，用于判断是否可能是命令。
 *
 * `admitAcpPrompt` 会把纯文本批合并为单个 text 块；一旦批里带图/资源，
 * 数组长度必然大于 1。因此"恰好一个 text 块"就是纯文本批的充要条件，
 * 不需要再扫描块内容。带任何附件的提交天然不进命令分支，与命令注册表
 * "ACP 侧永远以空附件执行"的前提一致。
 *
 * @param content - `admitAcpPrompt` 产出的核心内容块（按线序）。
 * @returns 命令行原文；不是纯文本批时返回 undefined。
 */
export function singleCommandLine(content: readonly ContentBlock[]): string | undefined {
  if (content.length !== 1) return undefined
  const block = content[0]
  if (block === undefined || block.type !== 'text') return undefined
  return block.text
}
