/**
 * 构建脚本：把 src/index.ts 打包为单文件 lib/index.js。
 *
 * 为什么用打包而不是逐文件转译：
 * - 运行时插件由 DSH 的 cordis 加载器从 profile 的 node_modules 解析，
 *   单文件产物让安装/软链只需面对一个入口；
 * - @agentclientprotocol/sdk 与 zod 一并打进产物（它们只被本插件自己使用，
 *   不与宿主交换对象实例），避免它们缺失时的解析问题；
 * - 所有 @deepseek-ai/* 宿主包一律外部化：它们必须解析到宿主运行时的同一份
 *   模块实例（cordis/dsh-agent 等），打包副本会造成双实例。
 */
import { build } from 'esbuild'

const result = await build({
  entryPoints: ['src/index.ts'],
  outfile: 'lib/index.js',
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  sourcemap: true,
  legalComments: 'inline',
  external: [
    // 宿主运行时提供的包：必须与宿主共享同一模块实例，严禁打进产物。
    '@deepseek-ai/*',
    'node:*',
  ],
  logLevel: 'info',
})

if (result.errors.length > 0) {
  process.exitCode = 1
}
