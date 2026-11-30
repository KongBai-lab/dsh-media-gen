/**
 * dsh-media-gen 渲染契约测试（node:test）
 *
 * 运行方式：在有 node（>= 20，建议 22 LTS）的开发机执行
 *     cd plugins/dsh-media-gen && node --test test/
 * 本机（鸿蒙 DSHM 端侧）node 不可用：`$F/bin/node` 垫片是坏的
 * （`/bin/sh $F/bin/node -v` → bad interpreter；`/bin/sh $F/bin/pnpm -v` → node: Permission denied），
 * 因此本文件在端侧只做语法审读，**未在本机执行**。
 *
 * 背景（2026-10-21 事故）：DSH 工具结果图片内容块契约是
 *     { type: 'image', attachment: ref }
 * 0.1.0–0.1.4 曾写成 { type: 'image', ref } → 请求投影读 block.attachment 抛 TypeError →
 * 被包装成 TRANSPORT → 畸形块持久化，会话永久失败。本测试锁死该契约。
 *
 * 覆盖 5 个用例（规格要求）：
 *   1. 空 images → render 只产出 text 块；
 *   2. 合法 attachmentId → 图片块必须是 { type:'image', attachment: <ref> }（不是 ref）；
 *   3. 缺 attachmentId / null 项 → 跳过，不产生畸形块；
 *   4. 总字节超预算（单张 >1 MB）→ 只回文件路径、不登记附件；
 *   5. registeredRenderIsStale() 两分支（stale=true → 兼容补丁接管；false → 源码 render 接管）。
 * 另附 1 个源码审计用例，防止有人把字段名改回旧写法。
 *
 * 实现假设（重要，改测试前先读）：
 * - lib/index.js 的 output.render 是内联在 defineTool({...}) 里的匿名函数，未单独导出；其顶部
 *   静态 import 了 @deepseek-ai/schemastery / @deepseek-ai/dsh-tools，而插件 package.json 不声明
 *   这两个依赖（运行时由 DSH Host 提供），普通开发机上直接 `import '../lib/index.js'` 会解析失败。
 *   因此 render 层用例的做法是：用 stub 替换这两条 import 后执行 index.js 的**真实源码**，
 *   拿到的 render 函数逐字来自源文件（不是复制品）。若 index.js 顶层结构变化导致加载失败，
 *   本文件会显式报错，提示同步更新加载器。
 * - generate 层用例直接 import '../lib/impl.js'（它只依赖 node: 内置模块），用 fake fetch +
 *   fake ctx 跑真实 generate()：不触网、不写工作区（输出到 os.tmpdir()，用例结束删除）。
 * - 用例 5 需要模拟「index.js mtime 晚于 / 早于本进程启动」两种状态：临时改 index.js 的 **mtime**
 *   （不碰文件内容），finally 恢复原 mtime。这是测试内的可控副作用，**不修改 lib/ 任何代码**。
 * - impl.js 把 count clamp 到 1..4，所以「单次 7 张超预算」不可达；用例 4 走等价的
 *   「总字节 <1 MB」分支（单张 >1 MB），预算判断代码路径相同。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TEST_DIR = fileURLToPath(new URL('.', import.meta.url))
const LIB_DIR = join(TEST_DIR, '..', 'lib')
const INDEX_PATH = join(LIB_DIR, 'index.js')
const IMPL_PATH = join(LIB_DIR, 'impl.js')

// ---- 加载层：用 stub 执行 index.js 真实源码，取回 apply() 注册的工具定义 --------------------

/** z 链式 stub：z.string().role(...).description(...).default(...) 任意链式调用都返回同一个可调用链对象。 */
const chain = new Proxy(function () {}, {
  get: () => chain,
  apply: () => chain,
})
const zStub = new Proxy({}, {
  get: (_target, prop) => (prop === 'object' ? (shape) => shape : () => chain),
})

/**
 * 读 lib/index.js 源码，去掉 @deepseek-ai/* 静态 import 与 export 前缀后执行，返回 { apply }。
 * 不直接 import '../lib/index.js' 的原因见文件头「实现假设」。
 */
function loadIndexWithStubbedImports() {
  const source = readFileSync(INDEX_PATH, 'utf8')
  if (!/export function apply/.test(source)) {
    throw new Error('lib/index.js 结构已变化（找不到 `export function apply`），请同步更新本测试的加载器')
  }
  const body = source
    .replace(/^import\s+.*$/gm, '') // 去掉 @deepseek-ai/* 静态 import，改由参数 stub 提供
    .replace(/^export\s+/gm, '') // export 在 new Function 体内非法
  const factory = new Function('z', 'defineTool', `${body}\nreturn { apply }`)
  return factory(zStub, (definition) => definition) // defineTool stub：原样返回工具定义对象
}

/** 跑一遍 apply()，捕获工具注册，返回 media_generate_image 的工具定义。 */
function captureImageTool() {
  const { apply } = loadIndexWithStubbedImports()
  const definitions = []
  apply({ tools: { register: (definition) => definitions.push(definition) } }, {})
  const imageTool = definitions.find((definition) => definition.name === 'media_generate_image')
  const listTool = definitions.find((definition) => definition.name === 'media_list_models')
  assert.ok(imageTool, 'apply() 应注册 media_generate_image 工具')
  assert.ok(listTool, 'apply() 应注册 media_list_models 工具')
  return imageTool
}

// ---- generate 层辅助：fake ctx / fake fetch / 临时目录 --------------------------------------

/** 真实 generate 用到的 ctx 能力（tools / workingDirectory / attachments）的最小 fake。 */
function makeCtx({ dir, toolDefinition, refs } = {}) {
  return {
    get(key) {
      if (key === 'tools') {
        if (!toolDefinition) return undefined
        return { get: (name) => (name === 'media_generate_image' ? toolDefinition : undefined) }
      }
      if (key === 'workingDirectory') return { ensure: async () => dir }
      if (key === 'attachments') {
        return {
          saveImage: async (payload) => {
            const ref = {
              attachmentId: `att-${refs.length + 1}`,
              mediaType: payload.mediaType,
              bytes: payload.data.length,
              name: payload.name,
            }
            refs.push(ref)
            return ref
          },
        }
      }
      return undefined
    },
  }
}

/** 假 fetch：只实现 postJson 需要的 ok / status / headers.get / text（zhipu 走 b64_json，不下载）。 */
function makeFetchStub(bytes) {
  return async () => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    text: async () => JSON.stringify({ data: [{ b64_json: Buffer.from(bytes).toString('base64') }] }),
  })
}

async function withFetchStub(bytes, run) {
  const original = globalThis.fetch
  globalThis.fetch = makeFetchStub(bytes)
  try {
    return await run()
  } finally {
    globalThis.fetch = original
  }
}

/** 造带 PNG 魔数的字节，让 impl.js 的 sniffMediaType 判成 image/png。 */
function pngBytes(size) {
  const bytes = Buffer.alloc(size)
  bytes[0] = 0x89
  bytes[1] = 0x50
  bytes[2] = 0x4e
  bytes[3] = 0x47
  return bytes
}

const BASE_CONFIG = { zhipuApiKey: 'test-key', defaultModel: 'glm-image', aspect: '1:1', outputDir: 'out' }
const BASE_EXEC = { agent: {}, signal: undefined }

const impl = await import('../lib/impl.js')

function makeTmpDir() {
  return mkdtempSync(join(tmpdir(), 'dsh-media-gen-contract-'))
}

// ---- 用例 1–3：render 层（走 index.js 真实源码） -------------------------------------------

test('用例1：空 images → render 只产出 text 块', () => {
  const imageTool = captureImageTool()
  const blocks = imageTool.output.render({}, { summary: '本次没有图片' })
  assert.deepEqual(blocks, [{ type: 'text', text: '本次没有图片' }])
  assert.equal(blocks.length, 1)
})

test('用例2：合法 attachmentId → 图片块必须是 { type:"image", attachment: ref }（不是 ref）', () => {
  const imageTool = captureImageTool()
  const ref = { attachmentId: 'att-abc', mediaType: 'image/png', bytes: 128, width: 64, height: 64, name: 'a.png' }
  const blocks = imageTool.output.render({}, { summary: '已生成 1 张', images: [ref] })

  assert.equal(blocks.length, 2)
  assert.deepEqual(blocks[0], { type: 'text', text: '已生成 1 张' })
  assert.equal(blocks[1].type, 'image')
  assert.equal(blocks[1].attachment, ref, '图片块的引用必须放在 attachment 字段')
  assert.ok(!('ref' in blocks[1]), '禁止使用旧字段 ref（2026-10-21 TRANSPORT 事故根因）')
  assert.deepEqual(Object.keys(blocks[1]).sort(), ['attachment', 'type'], '图片块只允许 type + attachment 两个键')
})

test('用例3：缺 attachmentId / null 项 → 跳过，不产生畸形块', () => {
  const imageTool = captureImageTool()
  const valid = { attachmentId: 'att-1', mediaType: 'image/png', bytes: 8, width: 1, height: 1 }
  const blocks = imageTool.output.render({}, {
    summary: '混合输入',
    images: [
      null,
      { mediaType: 'image/png' }, // 缺 attachmentId
      { attachmentId: 42 }, // attachmentId 不是 string
      valid,
      {}, // 空对象
    ],
  })

  assert.equal(blocks.length, 2, '只有合法 ref 才产出图片块')
  assert.deepEqual(blocks[0], { type: 'text', text: '混合输入' })
  assert.deepEqual(blocks[1], { type: 'image', attachment: valid })
})

// ---- 用例 4：超预算只回路径 ----------------------------------------------------------------

test('用例4：总字节超预算（单张 >1 MB）→ 只回文件路径，不登记图片附件', async () => {
  const dir = makeTmpDir()
  const refs = []
  const ctx = makeCtx({ dir, refs })
  try {
    const result = await withFetchStub(pngBytes(1_050_000), () =>
      impl.generate(ctx, BASE_CONFIG, { prompt: '超预算测试', count: 1, aspect: '1:1' }, BASE_EXEC))

    assert.equal(result.files.length, 1)
    assert.ok(result.totalBytes >= 1_000_000, '总字节应超 1 MB 预算')
    assert.deepEqual(result.images, [], '超预算不得登记图片附件')
    assert.equal(result.attached, 0)
    assert.equal(refs.length, 0, 'saveImage 不应被调用')
    assert.match(result.summary, /结果只返回文件路径/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- 用例 5：registeredRenderIsStale() 两分支 ----------------------------------------------

/** 旧 bug 形态的 render（stale=true 时应被兼容补丁就地替换掉）。 */
const OLD_BUGGY_RENDER = (_args, value) => [{ type: 'image', ref: value.images && value.images[0] }]

function makePatchableTool() {
  return {
    name: 'media_generate_image',
    description: '旧描述（未重启窗口的注册层）',
    output: { render: OLD_BUGGY_RENDER },
  }
}

test('用例5a：stale=false（已重启/没改过）→ 源码 render 接管，不打补丁', async () => {
  const dir = makeTmpDir()
  const refs = []
  const toolDefinition = makePatchableTool()
  const ctx = makeCtx({ dir, toolDefinition, refs })
  const originalMtime = statSync(INDEX_PATH).mtime
  try {
    // 把 index.js 的 mtime 设到本进程启动前 1 分钟 → registeredRenderIsStale() === false
    const startedAt = Date.now() - process.uptime() * 1000
    const past = new Date(startedAt - 60_000)
    utimesSync(INDEX_PATH, past, past)

    const result = await withFetchStub(pngBytes(32), () =>
      impl.generate(ctx, BASE_CONFIG, { prompt: 'stale=false 测试', count: 1 }, BASE_EXEC))

    assert.equal(toolDefinition.output.render, OLD_BUGGY_RENDER, 'stale=false 时不应就地替换已注册的 render')
    assert.equal(toolDefinition.description, '旧描述（未重启窗口的注册层）', 'stale=false 时不应改描述')
    assert.equal(result.images.length, 1, '注册层判定可用 + 预算内 → 登记 1 张附件')
    assert.equal(result.attached, 1)
  } finally {
    utimesSync(INDEX_PATH, originalMtime, originalMtime)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('用例5b：stale=true（改了源码还没重启）→ 兼容补丁就地接管 render', async () => {
  const dir = makeTmpDir()
  const refs = []
  const toolDefinition = makePatchableTool()
  const ctx = makeCtx({ dir, toolDefinition, refs })
  const originalMtime = statSync(INDEX_PATH).mtime
  try {
    // 把 index.js 的 mtime 设到未来 10 分钟 → registeredRenderIsStale() === true
    const future = new Date(Date.now() + 10 * 60_000)
    utimesSync(INDEX_PATH, future, future)

    const result = await withFetchStub(pngBytes(32), () =>
      impl.generate(ctx, BASE_CONFIG, { prompt: 'stale=true 测试', count: 1 }, BASE_EXEC))

    assert.notEqual(toolDefinition.output.render, OLD_BUGGY_RENDER, 'stale=true 时应就地替换 render（旧函数必须被换掉）')
    assert.match(toolDefinition.description, /图片附件返回/, 'stale=true 时应同步更新工具描述')

    // 被替换后的 render 必须产出新契约块（attachment，而不是 ref）
    const blocks = toolDefinition.output.render({}, { summary: '补丁后', images: [refs[0]] })
    assert.equal(blocks[0].type, 'text')
    assert.equal(blocks[1].type, 'image')
    assert.equal(blocks[1].attachment, refs[0])
    assert.ok(!('ref' in blocks[1]), '兼容补丁同样禁止旧字段 ref')
    assert.equal(result.images.length, 1)
  } finally {
    utimesSync(INDEX_PATH, originalMtime, originalMtime)
    rmSync(dir, { recursive: true, force: true })
  }
})

// ---- 附加：源码审计（防止字段名被改回旧写法） ----------------------------------------------

test('源码审计：index.js / impl.js 的图片块仍用 attachment 字段，且没有 ref 写法', () => {
  const indexSource = readFileSync(INDEX_PATH, 'utf8')
  const implSource = readFileSync(IMPL_PATH, 'utf8')

  assert.match(indexSource, /type:\s*'image',\s*attachment:\s*image/, 'lib/index.js 的图片块必须用 attachment 字段')
  assert.doesNotMatch(indexSource, /type:\s*'image',\s*ref\s*:/, 'lib/index.js 不得出现旧的图片块 ref 字段写法')
  assert.match(implSource, /type:\s*'image',\s*attachment:\s*image/, 'lib/impl.js 的兼容补丁必须用 attachment 字段')
  assert.doesNotMatch(implSource, /type:\s*'image',\s*ref\s*:/, 'lib/impl.js 不得出现旧的图片块 ref 字段写法')
})
