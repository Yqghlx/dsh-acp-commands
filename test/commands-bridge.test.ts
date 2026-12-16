/**
 * commands-bridge 纯逻辑层的单元测试。
 *
 * 覆盖三块：过滤规则收敛（resolveCommandsFilter）、通告判定与映射
 * （isCommandAdvertised / buildAvailableCommands）、命令行识别
 * （singleCommandLine）。全部为纯函数，无需宿主运行时。
 */
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import type { CommandDescriptor } from '@deepseek-ai/dsh-commands'
import type { Agent } from '@deepseek-ai/dsh-agent'
import {
  buildAvailableCommands,
  isCommandAdvertised,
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
