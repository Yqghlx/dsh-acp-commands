/**
 * commands-bridge 纯逻辑层的单元测试。
 *
 * 覆盖三块：过滤规则收敛（resolveCommandsFilter）、通告判定与映射
 * （isCommandAdvertised / buildAvailableCommands）、命令行识别
 * （singleCommandLine）。全部为纯函数，无需宿主运行时。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { CommandDescriptor, CommandInvocation } from '@deepseek-ai/dsh-commands'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  buildAliasDefinition,
  buildAvailableCommands,
  isCommandAdvertised,
  resolveCommandAliases,
  resolveCommandsFilter,
  singleCommandLine,
  type CommandListSource,
} from '../src/commands-bridge.ts'

/** 构造一个只含 list 的注册表桩。 */
function stubRegistry(descriptors: readonly CommandDescriptor[]): CommandListSource {
  return { list: () => descriptors }
}

/** 最小 agent 桩：list 只按身份键分流，测试里传同一引用即可。 */
const AGENT = { session: { id: 's1' } } as unknown as Agent

const FULL_DESCRIPTORS: readonly CommandDescriptor[] = [
  { name: 'compact', description: 'Compact older conversation history' },
  { name: 'goal', description: 'Show or set the current goal', input: { hint: 'new goal' } },
  { name: 'review-image', description: 'Review attached image', input: { hint: 'focus', attachments: true } },
]

describe('resolveCommandsFilter', () => {
  it('缺省配置收敛为启用 + 不过滤', () => {
    const filter = resolveCommandsFilter(undefined)
    assert.equal(filter.enabled, true)
    assert.equal(filter.allow, undefined)
    assert.equal(filter.deny, undefined)
  })

  it('enabled: false 是唯一关闭方式', () => {
    assert.equal(resolveCommandsFilter({ enabled: false }).enabled, false)
    assert.equal(resolveCommandsFilter({}).enabled, true)
    assert.equal(resolveCommandsFilter({ enabled: true }).enabled, true)
  })

  it('空数组等价于未提供', () => {
    const filter = resolveCommandsFilter({ allow: [], deny: [] })
    assert.equal(filter.allow, undefined)
    assert.equal(filter.deny, undefined)
  })

  it('非空名单原样保留', () => {
    const filter = resolveCommandsFilter({ allow: ['compact'], deny: ['goal'] })
    assert.deepEqual(filter.allow, ['compact'])
    assert.deepEqual(filter.deny, ['goal'])
  })
})

describe('isCommandAdvertised', () => {
  it('未启用时一律不通告', () => {
    const filter = resolveCommandsFilter({ enabled: false })
    assert.equal(isCommandAdvertised(filter, 'compact'), false)
  })

  it('缺省过滤时全部通告', () => {
    const filter = resolveCommandsFilter(undefined)
    assert.equal(isCommandAdvertised(filter, 'compact'), true)
    assert.equal(isCommandAdvertised(filter, 'anything'), true)
  })

  it('黑名单优先于白名单', () => {
    const filter = resolveCommandsFilter({ allow: ['compact', 'goal'], deny: ['goal'] })
    assert.equal(isCommandAdvertised(filter, 'compact'), true)
    assert.equal(isCommandAdvertised(filter, 'goal'), false)
  })

  it('白名单排除未列出的命令', () => {
    const filter = resolveCommandsFilter({ allow: ['compact'] })
    assert.equal(isCommandAdvertised(filter, 'compact'), true)
    assert.equal(isCommandAdvertised(filter, 'goal'), false)
  })

  it('仅黑名单时只排除被禁命令', () => {
    const filter = resolveCommandsFilter({ deny: ['goal'] })
    assert.equal(isCommandAdvertised(filter, 'compact'), true)
    assert.equal(isCommandAdvertised(filter, 'goal'), false)
  })
})

describe('buildAvailableCommands', () => {
  it('按过滤规则映射描述符，字段与 ACP 规范一一对应', () => {
    const registry = stubRegistry(FULL_DESCRIPTORS)
    const filter = resolveCommandsFilter(undefined)
    const result = buildAvailableCommands(registry, AGENT, filter)
    assert.deepEqual(result, [
      { name: 'compact', description: 'Compact older conversation history' },
      { name: 'goal', description: 'Show or set the current goal', input: { hint: 'new goal' } },
      { name: 'review-image', description: 'Review attached image', input: { hint: 'focus' } },
    ])
  })

  it('禁用时返回空列表', () => {
    const registry = stubRegistry(FULL_DESCRIPTORS)
    const filter = resolveCommandsFilter({ enabled: false })
    assert.deepEqual(buildAvailableCommands(registry, AGENT, filter), [])
  })

  it('allow/deny 组合生效', () => {
    const registry = stubRegistry(FULL_DESCRIPTORS)
    const filter = resolveCommandsFilter({ allow: ['compact', 'goal'], deny: ['goal'] })
    const result = buildAvailableCommands(registry, AGENT, filter)
    assert.deepEqual(result, [
      { name: 'compact', description: 'Compact older conversation history' },
    ])
  })
})

describe('singleCommandLine', () => {
  it('单 text 块返回原文', () => {
    assert.equal(singleCommandLine([{ type: 'text', text: '/compact' }]), '/compact')
    assert.equal(singleCommandLine([{ type: 'text', text: '/model gpt' }]), '/model gpt')
  })

  it('多块（含图）返回 undefined', () => {
    const content = [
      { type: 'text', text: '/compact' },
      { type: 'image', data: 'aGk=', mimeType: 'image/png' },
    ] as never as Parameters<typeof singleCommandLine>[0]
    assert.equal(singleCommandLine(content), undefined)
  })

  it('空内容返回 undefined', () => {
    assert.equal(singleCommandLine([]), undefined)
  })

  it('非 text 块返回 undefined', () => {
    const content = [{ type: 'resource_link', name: 'x', uri: 'file:///x' }] as never as Parameters<typeof singleCommandLine>[0]
    assert.equal(singleCommandLine(content), undefined)
  })
})

describe('resolveCommandAliases', () => {
  it('缺省返回空 Map', () => {
    assert.equal(resolveCommandAliases(undefined).size, 0)
  })

  it('合法映射原样保留', () => {
    const result = resolveCommandAliases({ 'compact-now': 'compact' })
    assert.deepEqual([...result], [['compact-now', 'compact']])
  })

  it('别名/目标名字不合法时抛错', () => {
    assert.throws(() => resolveCommandAliases({ 'Compact-Now': 'compact' }), /alias name/)
    assert.throws(() => resolveCommandAliases({ 'ok': '大写' }), /target/)
    assert.throws(() => resolveCommandAliases({ 'ok': '' }), /target/)
  })

  it('别名与目标同名时抛错', () => {
    assert.throws(() => resolveCommandAliases({ compact: 'compact' }), /must differ/)
  })
})

describe('buildAliasDefinition', () => {
  /** 构造目标命令桩：记录收到的 invocation。 */
  function stubTarget() {
    const calls: CommandInvocation[] = []
    return {
      calls,
      definition: {
        name: 'compact',
        description: 'Compact older conversation history',
        handler: (invocation: CommandInvocation) => {
          calls.push(invocation)
          return { kind: 'success' as const, text: 'Compacted.' }
        },
      },
    }
  }

  // brandString 的品牌类型在测试里不便构造，双重断言注入最小桩对象。
  const BASE_INVOCATION = {
    commandId: 'cmd-x-1',
    agent: AGENT,
    rawInput: '',
    attachments: [],
    signal: new AbortController().signal,
  } as unknown as CommandInvocation

  it('元数据指向别名并说明是转发', () => {
    const alias = buildAliasDefinition('compact-now', 'compact', () => undefined)
    assert.equal(alias.name, 'compact-now')
    assert.match(alias.description, /Alias of \/compact/)
  })

  it('命中目标时透传 invocation 并返回其结果', async () => {
    const target = stubTarget()
    const alias = buildAliasDefinition('compact-now', 'compact', () => target.definition)
    const result = await alias.handler(BASE_INVOCATION)
    assert.deepEqual(result, { kind: 'success', text: 'Compacted.' })
    assert.equal(target.calls.length, 1)
    assert.equal((target.calls[0] as typeof BASE_INVOCATION).commandId, 'cmd-x-1')
  })

  it('目标缺席时返回可读的错误结果而非抛异常', async () => {
    const alias = buildAliasDefinition('compact-now', 'compact', () => undefined)
    const result = await alias.handler(BASE_INVOCATION)
    assert.deepEqual(result, {
      kind: 'error',
      text: '/compact is not registered in this session.',
    })
  })

  it('懒解析：目标晚注册也能命中（每次调用重新解析）', async () => {
    let target: ReturnType<typeof stubTarget>['definition'] | undefined
    const alias = buildAliasDefinition('compact-now', 'compact', () => target)
    const miss = await alias.handler(BASE_INVOCATION)
    assert.equal(miss.kind, 'error')
    target = stubTarget().definition
    const hit = await alias.handler(BASE_INVOCATION)
    assert.equal(hit.kind, 'success')
  })
})

describe('clientDeny（按客户端过滤通告）', () => {
  it('配置键统一小写、空数组条目丢弃', () => {
    const filter = resolveCommandsFilter({ clientDeny: { Orca: ['compact'], zed: [] } })
    assert.deepEqual([...filter.clientDeny.keys()], ['orca'])
  })

  it('命中客户端黑名单的命令对该客户端隐藏', () => {
    const filter = resolveCommandsFilter({ clientDeny: { orca: ['compact'] } })
    assert.equal(isCommandAdvertised(filter, 'compact', 'orca'), false)
    assert.equal(isCommandAdvertised(filter, 'compact', 'ORCA'), false)
    assert.equal(isCommandAdvertised(filter, 'compact', 'zed'), true)
    assert.equal(isCommandAdvertised(filter, 'compact'), true)
  })

  it('客户端黑名单不影响其它客户端与未知客户端', () => {
    const filter = resolveCommandsFilter({ clientDeny: { orca: ['compact'] } })
    assert.equal(isCommandAdvertised(filter, 'compact-now', 'orca'), true)
    assert.equal(isCommandAdvertised(filter, 'compact', undefined), true)
  })

  it('与全局 deny 独立生效、与 allow 组合生效', () => {
    const globalDeny = resolveCommandsFilter({ deny: ['goal'] })
    assert.equal(isCommandAdvertised(globalDeny, 'goal', 'orca'), false)
    const withAllow = resolveCommandsFilter({ allow: ['compact', 'goal'], clientDeny: { orca: ['compact'] } })
    assert.equal(isCommandAdvertised(withAllow, 'compact', 'orca'), false)
    assert.equal(isCommandAdvertised(withAllow, 'goal', 'orca'), true)
  })

  it('buildAvailableCommands 按客户端身份产出不同列表', () => {
    const registry = stubRegistry(FULL_DESCRIPTORS)
    const filter = resolveCommandsFilter({ clientDeny: { orca: ['compact'] } })
    const forOrca = buildAvailableCommands(registry, AGENT, filter, 'orca')
    assert.deepEqual(forOrca.map(c => c.name), ['goal', 'review-image'])
    const forOthers = buildAvailableCommands(registry, AGENT, filter)
    assert.deepEqual(forOthers.map(c => c.name), ['compact', 'goal', 'review-image'])
  })
})
