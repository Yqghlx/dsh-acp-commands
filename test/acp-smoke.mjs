/**
 * ACP 挂载冒烟测试：驱动真实的 `dsh --profile acp` 子进程，分两个场景验证：
 *
 * 场景 A（通用客户端，不带 clientInfo）：
 *   1. 插件加载不破坏启动（initialize 正常）；
 *   2. session/new 后收到 available_commands_update 且包含 /compact 与别名；
 *   3. `/compact` 被拦截执行（命令结果文本回传，不发起模型调用）；
 *   4. 别名 `/compact-now` 直通后转发执行；
 *   5. 非命令文本照常进入模型（真实 LLM 调用，验证无回归）；
 *   6. 未知命令回退进模型（不吞消息）。
 *
 * 场景 B（模拟 Orca，clientInfo.name = 'orca'）：
 *   7. 若配置了 clientDeny.orca，通告列表应隐藏 /compact、保留 /compact-now。
 *
 * 用法：node test/acp-smoke.mjs
 * 可用环境变量：
 * - DSH_BIN          dsh 可执行文件路径（默认取 PATH 里的 dsh）
 * - ACP_SMOKE_SKIP_MODEL=1   跳过真实模型调用（离线/无凭证时）
 *
 * 实现说明：最小化 ndjson JSON-RPC 客户端，不依赖 ACP SDK——测试工具
 * 本身保持零构建依赖，行为对协议帧格式一目了然。每个场景独立起停
 * dsh 进程，互不共享会话。
 */
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const DSH_BIN = process.env.DSH_BIN ?? 'dsh'
const SKIP_MODEL = process.env.ACP_SMOKE_SKIP_MODEL === '1'

let failures = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? '✔' : '✘'} ${name}${detail === '' ? '' : ` — ${detail}`}`)
  if (!ok) failures += 1
}
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))

/** 驱动一个 dsh --profile acp 进程跑完一个场景，返回本会话的通告列表。 */
async function runScenario({ label, clientInfo, withModelChecks }) {
  console.log(`\n── 场景 ${label} ──`)
  const sessionDir = mkdtempSync(join(tmpdir(), 'dsh-acp-smoke-'))
  const child = spawn(DSH_BIN, ['--profile', 'acp'], { stdio: ['pipe', 'pipe', 'pipe'] })
  let nextId = 1
  /** id → {resolve, reject}：在途请求表。 */
  const pending = new Map()
  /** 收到的 session/update 通知（按到达顺序追加）。 */
  const notifications = []
  let stderrTail = ''
  let exitCode = undefined

  child.stdout.setEncoding('utf8')
  createInterface({ input: child.stdout }).on('line', (line) => {
    const trimmed = line.trim()
    // 防御：stdout 属于协议，但宿主异常时可能混入日志行，直接跳过。
    if (!trimmed.startsWith('{')) return
    let msg
    try { msg = JSON.parse(trimmed) } catch { return }
    if (msg.id !== undefined && pending.has(msg.id)) {
      const handler = pending.get(msg.id)
      pending.delete(msg.id)
      if (msg.error !== undefined) handler.reject(new Error(`RPC #${msg.id} 错误: ${JSON.stringify(msg.error)}`))
      else handler.resolve(msg.result)
    } else if (msg.method === 'session/update') {
      notifications.push(msg.params)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (data) => {
    // stderr 保留尾部若干字符用于失败诊断，不刷屏。
    stderrTail = (stderrTail + data).slice(-2000)
  })
  child.on('exit', (code) => { exitCode = code })

  /** 发送一条 JSON-RPC 请求并等待其响应。 */
  function request(method, params, timeoutMs = 30000) {
    const id = nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`RPC ${method} 超时（${timeoutMs}ms）`))
      }, timeoutMs)
      pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  /** 轮询等待满足条件的通知出现。 */
  async function waitForUpdate(predicate, label_, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const found = notifications.find(predicate)
      if (found !== undefined) return found
      // 子进程提前退出时立即失败，避免傻等超时。
      if (exitCode !== undefined) throw new Error(`dsh 进程已退出（code=${exitCode}）`)
      await sleep(100)
    }
    const seen = [...new Set(notifications.map(n => n?.update?.sessionUpdate))].join(', ') || '（无）'
    throw new Error(`等待 ${label_} 超时；已收到的更新类型: ${seen}`)
  }

  /** 某会话在指定序号之后的 agent_message_chunk 文本。 */
  function chunksSince(sessionId, from) {
    return notifications
      .filter(n => n?.sessionId === sessionId && n?.update?.sessionUpdate === 'agent_message_chunk')
      .slice(from)
      .map(n => n?.update?.content?.text ?? '')
      .join('')
  }

  function countChunks(sessionId) {
    return notifications.filter(n => n?.sessionId === sessionId && n?.update?.sessionUpdate === 'agent_message_chunk').length
  }

  try {
    // 1. initialize：插件加载不破坏启动。
    const init = await request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      ...clientInfo === undefined ? {} : { clientInfo },
    }, 60000)
    check(`${label}: initialize 返回协议版本 1`, init?.protocolVersion === 1, `protocolVersion=${init?.protocolVersion}`)

    // 2. session/new + 命令通告。
    const created = await request('session/new', { cwd: sessionDir, mcpServers: [] }, 90000)
    const sessionId = created?.sessionId
    check(`${label}: session/new 返回 sessionId`, typeof sessionId === 'string' && sessionId.length > 0)

    const adv = await waitForUpdate(
      n => n?.update?.sessionUpdate === 'available_commands_update' && n?.sessionId === sessionId,
      `${label}: available_commands_update`,
    )
    const names = (adv?.update?.availableCommands ?? []).map(c => c.name)
    check(`${label}: 收到命令通告`, names.length > 0, `共 ${names.length} 条: ${names.join(', ')}`)

    if (!withModelChecks) return { names, sessionId }

    // 3. /compact 拦截：空会话应得到命令结果文本，且不产生模型输出。
    check(`${label}: 通告包含 /compact`, names.includes('compact'))
    check(`${label}: 通告包含别名 /compact-now（若已配置）`, names.includes('compact-now'),
      names.includes('compact-now') ? '' : '（未配置别名则跳过）')

    const beforeCompact = countChunks(sessionId)
    const compactReply = await request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: '/compact' }],
    }, 60000)
    const compactText = chunksSince(sessionId, beforeCompact)
    check(`${label}: /compact 以 end_turn 结束`, compactReply?.stopReason === 'end_turn', `stopReason=${compactReply?.stopReason}`)
    check(`${label}: /compact 返回命令结果文本（非模型输出）`,
      /ompact/.test(compactText) && compactText.length < 500,
      `文本: ${JSON.stringify(compactText.slice(0, 120))}`)

    // 3.5 别名链路：别名直通 → 桥接转发到 compact 的 handler。
    if (names.includes('compact-now')) {
      const beforeAlias = countChunks(sessionId)
      const aliasReply = await request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: '/compact-now' }],
      }, 60000)
      const aliasText = chunksSince(sessionId, beforeAlias)
      check(`${label}: /compact-now 以 end_turn 结束`, aliasReply?.stopReason === 'end_turn', `stopReason=${aliasReply?.stopReason}`)
      check(`${label}: /compact-now 转发到 compact 并返回结果`, /ompact/.test(aliasText) && aliasText.length < 500,
        `文本: ${JSON.stringify(aliasText.slice(0, 120))}`)
    }

    // 5. 非命令文本照常进入模型（真实 LLM 调用）。
    if (SKIP_MODEL) {
      console.log(`↷ ${label}: 跳过模型调用验证（ACP_SMOKE_SKIP_MODEL=1）`)
    } else {
      const beforeModel = countChunks(sessionId)
      const modelReply = await request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: '只回复两个字：成功' }],
      }, 120000)
      const modelText = chunksSince(sessionId, beforeModel)
      check(`${label}: 普通 prompt 以 end_turn 结束`, modelReply?.stopReason === 'end_turn', `stopReason=${modelReply?.stopReason}`)
      check(`${label}: 普通 prompt 收到模型输出`, modelText.trim().length > 0, `输出: ${JSON.stringify(modelText.slice(0, 60))}`)

      // 6. 未知命令回退：execute 对未注册名返回 undefined，必须照常发给模型
      //    （不吞消息）。用"未知命令 + 固定回复"同时验证回退与模型路径。
      const beforeUnknown = countChunks(sessionId)
      const unknownReply = await request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: '/definitely-not-a-command-abc 只回复两个字：回退' }],
      }, 120000)
      const unknownText = chunksSince(sessionId, beforeUnknown)
      check(`${label}: 未知命令以 end_turn 结束（未按命令结算失败）`, unknownReply?.stopReason === 'end_turn', `stopReason=${unknownReply?.stopReason}`)
      check(`${label}: 未知命令回退进模型（未被吞掉）`, unknownText.includes('回退'), `输出: ${JSON.stringify(unknownText.slice(0, 60))}`)
    }

    // 收尾：尽力关闭会话，失败不影响结论。
    await request('session/close', { sessionId }, 20000).catch(() => {})
    return { names, sessionId }
  } catch (error) {
    failures += 1
    console.error(`✘ 场景 ${label} 异常:`, error?.message ?? error)
    if (stderrTail.trim().length > 0) console.error('── dsh stderr 尾部 ──\n' + stderrTail.trim().split('\n').slice(-15).join('\n'))
    return { names: [], sessionId: undefined }
  } finally {
    child.kill('SIGTERM')
    await Promise.race([once(child, 'exit'), sleep(5000)])
    child.kill('SIGKILL')
    try { rmSync(sessionDir, { recursive: true, force: true }) } catch { /* 临时目录留给系统清理 */ }
  }
}

// 场景 A：通用客户端（不带 clientInfo）——全量检查含真实模型调用。
const scenarioA = await runScenario({ label: 'A 通用', clientInfo: undefined, withModelChecks: true })

// 场景 B：模拟 Orca 身份——若配置了 clientDeny.orca，/compact 应被隐藏。
const scenarioB = await runScenario({
  label: 'B Orca 身份',
  clientInfo: { name: 'orca', title: 'Orca', version: '1' },
  withModelChecks: false,
})
const orcaHidden = scenarioB.names.length > 0 && !scenarioB.names.includes('compact')
const orcaKeepsAlias = scenarioB.names.includes('compact-now')
// 未配置 clientDeny.orca 时两个断言都不适用；配置了则必须同时满足。
const clientDenyConfigured = scenarioA.names.includes('compact') && !scenarioB.names.includes('compact')
if (scenarioA.names.includes('compact')) {
  check('B: Orca 身份下 /compact 被按客户端隐藏', orcaHidden,
    orcaHidden ? '' : '（未配置 clientDeny.orca 则跳过）')
  check('B: Orca 身份下别名 /compact-now 保留', clientDenyConfigured ? orcaKeepsAlias : true)
}

console.log(failures === 0 ? '\n全部通过 ✔' : `\n${failures} 项失败 ✘`)
process.exit(failures === 0 ? 0 : 1)
