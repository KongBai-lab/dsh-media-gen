/**
 * dsh-media-gen —— 薄壳层。
 *
 * 只在启动时做两件事：声明 Config（含 secret 字段，供「设置 → 插件」录入）
 * 与注册工具；真正的实现放在 impl.js，每次调用动态 import，改完即生效（无需重启）。
 *
 * 视频（二期）只留接口：lib/video.js 的 submit/poll 契约，本版不注册工具。
 *
 * 2026-11-09：为两个工具补 `timeoutMs`（生图 600s / 列模型 30s），配合 impl.js 的
 * exec.signal 贯通与结构化错误码（code 字段）；本文件改动需重启 DSHM 生效。
 */
import z from '@deepseek-ai/schemastery'
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'media-gen'

export const Config = z.object({
  zhipuApiKey: z.string().role('secret').description('智谱 API Key（GLM-Image / CogView）'),
  arkApiKey: z.string().role('secret').description('火山方舟 API Key（Seedream）'),
  defaultModel: z.string().default('glm-image').description('默认模型 key'),
  aspect: z.string().default('2:3').description('默认比例 1:1 / 2:3 / 3:4 / 4:3 / 16:9 / 9:16'),
  outputDir: z.string().default('generated').description('工作区输出目录'),
  strictTls: z.boolean().default(false).description('严格校验 TLS（端侧默认关闭）'),
})

export const inject = ['tools']

const load = () => import(`./impl.js?t=${Date.now()}`)

export function apply(ctx, config) {
  ctx.tools.register(defineTool({
    name: 'media_generate_image',
    description: '按已完成的设计需求生成图片。prompt 必须是结构化改写后的提示词（中文模型用中文，Seedream 中文/英文均可）；不要把用户口语直接放进来。小图（单次 ≤6 张、总 <1 MB）以图片附件返回、可直接查看；超出预算或登记失败时只返回文件路径。',
    parameters: {
      prompt: { type: 'string', required: true, description: '结构化提示词' },
      model: { type: 'string', description: '模型 key（media_list_models 可查）；缺省用插件默认模型' },
      aspect: { type: 'string', description: '比例 1:1 / 2:3 / 3:4 / 4:3 / 16:9 / 9:16' },
      negative: { type: 'string', description: '负面提示词（当前两家模型均不支持；传了会被忽略并在结果中提示）' },
      seed: { type: 'number', description: '随机种子（当前两家模型均不支持；传了会被忽略并在结果中提示）' },
      count: { type: 'number', default: 1, description: '一次生成张数（1–4；逐张调用，按张计费）' },
    },
    timeoutMs: 600000,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => {
        const blocks = [{ type: 'text', text: value.summary }]
        // 契约：工具结果图片内容块是 { type:'image', attachment: ref }。
        // 2026-10-21 故障根因：曾误写为 { type:'image', ref }，导致下一次 LLM 请求投影抛 TypeError → TRANSPORT。
        for (const image of value.images || []) {
          if (!image || typeof image.attachmentId !== 'string') continue
          blocks.push({ type: 'image', attachment: image })
        }
        return blocks
      },
    },
    async execute(args, exec) {
      const impl = await load()
      return impl.generate(ctx, config, args, exec)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'media_list_models',
    description: '列出本机 media-gen 插件可用的生图模型、价格、提示词语言与参数能力，用于选型后再调用 media_generate_image。',
    parameters: {},
    timeoutMs: 30000,
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [{ type: 'text', text: value.text }],
    },
    async execute() {
      const impl = await load()
      return impl.listModels(config)
    },
  }))
}
