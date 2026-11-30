/**
 * impl.js —— media-gen 的实现层（每次调用动态 import，改完即生效）。
 *
 * 一期 provider：智谱（GLM-Image / CogView-3-Flash / CogView-4）、火山方舟（Seedream）。
 * 视频见 ./video.js（仅契约，未启用）。
 */
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const implVersion = 'media-gen/0.1.7'

/** 比例 → 像素（同时满足智谱 32 倍数与 Seedream 总像素范围）。 */
export const ASPECTS = {
  '1:1': [1024, 1024],
  '2:3': [1024, 1536],
  '3:4': [960, 1280],
  '4:3': [1280, 960],
  '16:9': [1536, 864],
  '9:16': [864, 1536],
}

export const MODELS = {
  'glm-image': { provider: 'zhipu', id: 'glm-image', lang: 'zh', price: 0.1, caps: { seed: false, negative: false }, note: '中文海报/文字密集；0.1 元/次' },
  'cogview-3-flash': { provider: 'zhipu', id: 'cogview-3-flash', lang: 'zh', price: 0, caps: { seed: false, negative: false }, note: '免费档；画风稳、控制力弱' },
  'cogview-4': { provider: 'zhipu', id: 'cogview-4', lang: 'zh', price: 0.06, caps: { seed: false, negative: false }, note: '免费档之上的细节档' },
  'seedream-4.0': { provider: 'ark', id: 'doubao-seedream-4-0-250828', lang: 'zh', price: 0.2, caps: { seed: false, negative: false }, note: '2K；参考图本期未接' },
  'seedream-5.0-lite': { provider: 'ark', id: 'doubao-seedream-5-0-lite-260128', lang: 'zh', price: 0.22, caps: { seed: false, negative: false }, note: '3K；性价比档' },
  'seedream-5.0-pro': { provider: 'ark', id: 'doubao-seedream-5-0-pro-260628', lang: 'zh', price: 0.3, caps: { seed: false, negative: false }, note: '4K；画质最高档' },
}

/**
 * index.js 里的 output.render 在 Host 启动时固化：改了它必须重启 DSHM 才生效。
 * 若 index.js 的 mtime 晚于本进程启动时间，说明当前注册的仍是旧 render（会产出畸形的
 * { type:'image', ref } 块，把会话历史写坏）。
 */
function registeredRenderIsStale() {
  try {
    const startedAt = Date.now() - process.uptime() * 1000
    return statSync(new URL('./index.js', import.meta.url)).mtimeMs > startedAt + 1000
  } catch { return false }
}

/** 新契约的图片块 render：{ type:'image', attachment: ref }。 */
const CANONICAL_IMAGE_RENDER = (_args, value) => {
  const blocks = [{ type: 'text', text: value.summary }]
  for (const image of value.images || []) {
    if (!image || typeof image.attachmentId !== 'string') continue
    blocks.push({ type: 'image', attachment: image })
  }
  return blocks
}

/**
 * 「已改源码但尚未重启」窗口的兼容补丁：工具定义对象（defineTool 返回）未冻结，
 * tools.get() 返回的是同一引用，可就地替换 output.render，让本次/后续请求立即使用新契约。
 * 重启后 registeredRenderIsStale() 为 false，不再打补丁，由 index.js 源码接管。
 * @returns 当前注册层是否已能产出合法图片块。
 */
function ensureCanonicalRender(ctx) {
  if (!registeredRenderIsStale()) return true
  try {
    const tools = ctx.get('tools')
    const def = tools && typeof tools.get === 'function' ? tools.get('media_generate_image') : undefined
    if (!def || !def.output || typeof def.output.render !== 'function') return false
    def.output.render = CANONICAL_IMAGE_RENDER
    def.description = '按已完成的设计需求生成图片。prompt 必须是结构化改写后的提示词（中文模型用中文，Seedream 中文/英文均可）；不要把用户口语直接放进来。小图（单次 ≤6 张、总 <1 MB）以图片附件返回、可直接查看；超出预算或登记失败时只返回文件路径。'
    return true
  } catch { return false }
}

function fail(summary, code = 'E_UNKNOWN', extra = {}) {
  return { error: true, summary, code, files: [], images: [], ...extra }
}

/** 备用 key 文件（设置页出现之前用；放 DSH_HOME 或工作区 .keys 下）。 */
const KEY_FILES = [
  join(process.cwd(), 'media-gen.keys.txt'),
  join(process.cwd(), 'media-gen.keys.json'),
  join(process.env.DSH_HOME || '', 'media-gen.keys.json'),
].filter(Boolean)

function cleanSecret(value) {
  return typeof value === 'string' ? value.replace(/[\s\u0000-\u001f]+/g, '') : ''
}

/** 宽松解析：优先 txt 的 `zhipu=... / ark=...` 行格式，其次 JSON，最后正则兜底。 */
function parseKeyText(text) {
  const out = {}
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue
    const match = trimmed.match(/^(zhipu|ark|智谱|火山)\s*[=:]\s*(.+)$/i)
    if (match === null) continue
    const where = /^(zhipu|智谱)$/i.test(match[1]) ? 'zhipuApiKey' : 'arkApiKey'
    const cleaned = cleanSecret(match[2])
    if (cleaned) out[where] = cleaned
  }
  if (Object.keys(out).length > 0) return out

  try {
    const parsed = JSON.parse(text)
    if (parsed && typeof parsed === 'object') {
      for (const field of ['zhipuApiKey', 'arkApiKey']) {
        const cleaned = cleanSecret(parsed[field])
        if (cleaned) out[field] = cleaned
      }
      return out
    }
  } catch { /* 落到宽松解析 */ }
  const pattern = /"(zhipuApiKey|arkApiKey)"\s*:\s*"([^"]*)"/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    const cleaned = cleanSecret(match[2])
    if (cleaned) out[match[1]] = cleaned
  }
  return out
}

function readKeyFile() {
  for (const file of KEY_FILES) {
    try {
      const parsed = parseKeyText(readFileSync(file, 'utf8'))
      if (Object.keys(parsed).length > 0) return parsed
    } catch { /* 文件不存在或不可读，继续 */ }
  }
  return {}
}

function apiKeyFor(provider, config) {
  const field = provider === 'zhipu' ? 'zhipuApiKey' : 'arkApiKey'
  const fromConfig = config && config[field]
  if (typeof fromConfig === 'string' && fromConfig.trim()) return fromConfig.trim()
  const fromFile = readKeyFile()[field]
  if (typeof fromFile === 'string' && fromFile.trim()) return fromFile.trim()
  const envName = provider === 'zhipu' ? 'ZHIPU_API_KEY' : 'ARK_API_KEY'
  const fromEnv = process.env[envName]
  return typeof fromEnv === 'string' && fromEnv.trim() ? fromEnv.trim() : ''
}

async function fetchWithTimeout(url, options, timeoutMs, externalSignal) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  const onAbort = () => ac.abort()
  if (externalSignal) {
    if (externalSignal.aborted) ac.abort()
    else externalSignal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    return await fetch(url, { ...options, signal: ac.signal })
  } finally {
    clearTimeout(timer)
    if (externalSignal) externalSignal.removeEventListener('abort', onAbort)
  }
}

async function postJson(url, body, headers, timeoutMs = 150000, signal) {
  const resp = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }, timeoutMs, signal)
  const text = await resp.text()
  let json = null
  try { json = JSON.parse(text) } catch { json = null }
  if (!resp.ok) {
    const reason = json ? JSON.stringify(json).slice(0, 500) : text.slice(0, 500)
    throw Object.assign(new Error(`HTTP ${resp.status}：${reason}`), { code: `HTTP_${resp.status}` })
  }
  return json ?? { raw: text.slice(0, 500) }
}

async function download(url, timeoutMs = 180000, signal) {
  const resp = await fetchWithTimeout(url, { method: 'GET' }, timeoutMs, signal)
  if (!resp.ok) {
    const text = await resp.text()
    throw Object.assign(new Error(`下载图片失败 HTTP ${resp.status}：${text.slice(0, 300)}`), { code: `HTTP_${resp.status}` })
  }
  const mediaType = (resp.headers.get('content-type') || 'image/png').split(';')[0].trim()
  const buf = Buffer.from(await resp.arrayBuffer())
  return { buf, mediaType: mediaType.startsWith('image/') ? mediaType : 'image/png' }
}

/** 按文件头判断真实图片类型（部分 API 的 content-type 与字节不一致）。 */
function sniffMediaType(buf) {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 12 && buf.slice(0, 4).toString() === 'RIFF' && buf.slice(8, 12).toString() === 'WEBP') return 'image/webp'
  return 'image/png'
}

async function resolveOutputDir(ctx, config, exec) {
  let cwd = null
  try {
    const wd = ctx.get('workingDirectory')
    if (wd && exec && exec.agent) cwd = await wd.ensure(exec.agent, exec.signal)
  } catch { /* 回退 */ }
  if (!cwd) cwd = process.cwd()
  const dir = join(cwd, config.outputDir || 'generated')
  mkdirSync(dir, { recursive: true })
  return dir
}

function slugify(text, limit = 36) {
  const s = String(text || 'image').replace(/[^\w\u4e00-\u9fff-]+/g, '-').slice(0, limit).replace(/^-|-$/g, '')
  return s || 'image'
}

/** 单张生成：调 provider 拿字节，落盘，返回文件路径。 */
async function generateOne(ctx, config, exec, args, model, modelKey, key, aspect, w, h, seed, index) {
  const signal = exec && exec.signal
  const caps = model.caps || { seed: false, negative: false }
  let imageUrl = null
  let buf = null
  let mediaType = 'image/png'
  if (model.provider === 'zhipu') {
    const body = { model: model.id, prompt: args.prompt, size: `${w}x${h}` }
    if (caps.seed && seed !== undefined) body.seed = seed
    if (caps.negative && typeof args.negative === 'string' && args.negative.trim()) body.negative_prompt = args.negative
    const json = await postJson('https://open.bigmodel.cn/api/paas/v4/images/generations', body,
      { Authorization: `Bearer ${key}` }, 150000, signal)
    imageUrl = json?.data?.[0]?.url
    if (!imageUrl && json?.data?.[0]?.b64_json) {
      buf = Buffer.from(json.data[0].b64_json, 'base64')
      mediaType = 'image/png'
    }
  } else {
    const body = {
      model: model.id, prompt: args.prompt, size: `${w}x${h}`,
      response_format: 'url', watermark: false, sequential_image_generation: 'disabled',
    }
    if (caps.seed && seed !== undefined) body.seed = seed
    if (caps.negative && typeof args.negative === 'string' && args.negative.trim()) body.negative_prompt = args.negative
    const json = await postJson('https://ark.cn-beijing.volces.com/api/v3/images/generations', body,
      { Authorization: `Bearer ${key}` }, 150000, signal)
    imageUrl = json?.data?.[0]?.url
  }
  if (!buf && !imageUrl) throw Object.assign(new Error(`模型 ${modelKey} 没有返回图片 URL`), { code: 'NO_IMAGE' })
  if (!buf) {
    const got = await download(imageUrl, 180000, signal)
    buf = got.buf
    mediaType = got.mediaType
  }
  return finishImage(ctx, config, exec, { buf, mediaType }, {
    modelKey, model, aspect, w, h, seed, prompt: args.prompt, index,
  })
}

export async function generate(ctx, config, args, exec) {
  const modelKey = args.model || config.defaultModel || 'glm-image'
  const model = MODELS[modelKey]
  if (!model) return fail(`未知模型 key：${modelKey}。可用：${Object.keys(MODELS).join(', ')}`, 'E_BAD_MODEL')

  const key = apiKeyFor(model.provider, config)
  if (!key) {
    return fail(model.provider === 'zhipu'
      ? '未配置智谱 API Key：在 media-gen.keys.txt 里写 `zhipu=...`（或设置 ZHIPU_API_KEY）；本插件是用户层挂载，设置页不会显示配置项。'
      : '未配置火山方舟 API Key：在 media-gen.keys.txt 里写 `ark=...`（或设置 ARK_API_KEY）；本插件是用户层挂载，设置页不会显示配置项。', 'E_NO_KEY')
  }

  const aspect = args.aspect || config.aspect || '2:3'
  const [w, h] = ASPECTS[aspect] || ASPECTS['2:3']
  const count = Math.max(1, Math.min(4, Number(args.count) || 1))
  const startedAt = Date.now()
  const budgetMs = 560000
  const seed = Number.isFinite(Number(args.seed)) ? Math.trunc(Number(args.seed)) : undefined
  const caps = model.caps || { seed: false, negative: false }
  const ignored = []
  if (seed !== undefined && !caps.seed) ignored.push('seed')
  if (typeof args.negative === 'string' && args.negative.trim() && !caps.negative) ignored.push('negative')

  const results = []
  const failures = []
  const errorCodes = []
  const signal = exec && exec.signal
  for (let i = 1; i <= count; i++) {
    const remainingMs = budgetMs - (Date.now() - startedAt)
    if (i > 1 && remainingMs < 330000) {
      failures.push(`第 ${i} 张未发起：剩余预算 ${Math.round(remainingMs / 1000)}s 不足单张最坏 330s，请分批 count=1`)
      errorCodes.push('E_BUDGET')
      break
    }
    if (signal && signal.aborted) throw Object.assign(new Error('工具调用已取消（exec.signal 已 abort）'), { name: 'AbortError', code: 'CANCELLED' })
    try {
      results.push(await generateOne(ctx, config, exec, args, model, modelKey, key, aspect, w, h, seed, count > 1 ? i : 0))
    } catch (error) {
      if (error && (error.name === 'AbortError' || error.code === 'CANCELLED')) throw error
      const msg = String(error && error.message || error)
      const code = String((error && error.code) || (/HTTP 401/.test(msg) ? 'HTTP_401'
        : /HTTP 402|429/.test(msg) ? 'HTTP_402_429'
          : /HTTP 5\d\d/.test(msg) ? 'HTTP_5XX' : 'E_PROVIDER'))
      const hint = /HTTP 401/.test(msg) ? '（Key 无效或过期）'
        : /HTTP 402|429/.test(msg) ? '（限流或余额不足）'
          : /HTTP 5\d\d/.test(msg) ? '（服务端异常，可重试）' : ''
      errorCodes.push(code)
      failures.push(`第 ${i} 张失败${hint}：${msg.slice(0, 300)} [code=${code}]`)
    }
  }

  const files = results.map((r) => r.file)
  const totalBytes = results.reduce((sum, r) => sum + (r.bytes || 0), 0)

  // 附件预算：单次 ≤6 张且总 <1 MB（超出只回路径，避免超长会话里堆图拖慢请求投影）。
  const refs = []
  const renderSafe = ensureCanonicalRender(ctx)
  if (renderSafe && results.length > 0 && results.length <= 6 && totalBytes < 1_000_000) {
    const att = ctx.get('attachments')
    if (att && typeof att.saveImage === 'function') {
      for (const result of results) {
        try {
          const ref = await att.saveImage({
            data: new Uint8Array(result.data),
            mediaType: result.mediaType,
            name: result.file.split('/').pop(),
          })
          if (ref && typeof ref.attachmentId === 'string') refs.push(ref)
        } catch { /* 登记失败：该张只回路径，不影响其它张 */ }
      }
    }
  }
  const attached = refs.length > 0

  const cost = (model.price * files.length).toFixed(2)
  const lines = [
    `已生成 ${files.length} 张（模型 ${modelKey}，${w}x${h}，比例 ${aspect}，请求 ${count} 张）。`,
    ...files.map((f, i) => `${i + 1}. ${f}`),
    `参考成本 ¥${cost}。`,
    ignored.length > 0 ? `注意：${modelKey} 不支持 ${ignored.join(' / ')}，已忽略（负面约束请写进正向 prompt）。` : '',
    attached
      ? `图片已作为附件返回（${refs.length} 张），可直接查看。`
      : '结果只返回文件路径（附件预算：单次 ≤6 张且总 <1 MB；超出、登记失败或注册层未刷新时只给路径）。',
    ...failures,
  ].filter(Boolean)
  if (files.length === 0) return fail(lines.join('\n'), 'E_GENERATE_FAILED', { error: true, errors: failures, errorCodes })
  return {
    summary: lines.join('\n'),
    code: null,
    errorCodes,
    files,
    images: refs,
    model: modelKey,
    provider: model.provider,
    width: w,
    height: h,
    seed: seed ?? null,
    cost: Number(cost),
    prompt: args.prompt,
    failed: failures.length,
    attached: refs.length,
    totalBytes,
  }
}

async function finishImage(ctx, config, exec, image, meta) {
  const dir = await resolveOutputDir(ctx, config, exec)
  image.mediaType = sniffMediaType(image.buf)
  const ext = image.mediaType === 'image/jpeg' ? 'jpg' : image.mediaType === 'image/webp' ? 'webp' : 'png'
  const suffix = meta.index ? `-${meta.index}` : ''
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  const file = join(dir, `${slugify(meta.prompt)}-${meta.modelKey}-${meta.w}x${meta.h}${suffix}-${stamp}.${ext}`)
  writeFileSync(file, image.buf)

  // 2026-10-21 根因修复：工具结果的图片内容块契约是 { type:'image', attachment: ref }，
  // 不是 { type:'image', ref }（字段名写错会让 LLM 请求投影抛 TypeError 并被包装成 TRANSPORT，
  // 且畸形块持久化后该会话永久失败）。这里只产出字节与路径，附件登记与预算在 generate() 统一做。
  return { file, bytes: image.buf.length, data: image.buf, mediaType: image.mediaType }
}

export function listModels(config) {
  const rows = Object.entries(MODELS).map(([key, m]) => {
    const keyState = apiKeyFor(m.provider, config) ? '✅' : '⚠️未配置'
    return `${key.padEnd(20)} ${m.provider.padEnd(6)} ¥${String(m.price).padEnd(5)} ${m.lang}  ${keyState}  ${m.note}`
  })
  const text = [
    '模型 key              平台    价格   语言  Key       说明',
    '-'.repeat(96),
    ...rows,
    '',
    '提示：智谱模型中文提示词友好；Seedream 中文/英文均可。调用 media_generate_image 时传 model=<key>。',
    'seed / negative：两家目前均不支持（智谱图像 API 无此参数；火山 Seedream 4.x/5.x 的 seed 官方不生效），传入会被忽略并提示；负面约束请写进正向 prompt。',
  ].join('\n')
  return { text, models: MODELS }
}
