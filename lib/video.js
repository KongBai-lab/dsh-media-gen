/**
 * video.js —— 视频生成接口（二期预留，本版不注册工具）。
 *
 * 设计：submit → task_id；poll → 状态。接入时按 provider 实现 HTTP，
 * 任务提交后由 agent 侧用后台 job 轮询，不阻塞工具调用。
 * 详细端点与鉴权见工作区《视频生成API调研-2026-10.md》。
 */

export class VideoNotEnabled extends Error {
  constructor(message) {
    super(message)
    this.name = 'VideoNotEnabled'
  }
}

export const VIDEO_ENDPOINTS = {
  zhipu: {
    submit: 'POST https://open.bigmodel.cn/api/paas/v4/videos/generations',
    poll: 'GET https://open.bigmodel.cn/api/paas/v4/async-result/{task_id}',
    auth: 'Bearer',
    price: 'cogvideox-flash 免费 / cogvideox-3 1 元/次',
  },
  dashscope: {
    submit: 'POST .../api/v1/services/aigc/video-generation/video-synthesis',
    poll: 'GET .../api/v1/tasks/{task_id}',
    auth: 'Bearer + X-DashScope-Async: enable',
    price: '0.14–1.2 元/秒',
  },
  kling: {
    submit: 'POST https://api-beijing.klingai.com/text-to-video/{model}',
    poll: 'GET https://api-beijing.klingai.com/tasks?task_ids={id}',
    auth: 'Bearer',
    price: '0.3–1.0 元/秒',
  },
  ark: {
    submit: 'POST https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks',
    poll: 'GET https://ark.cn-beijing.volces.com/api/v3/contents/generations/tasks/{id}',
    auth: 'Bearer',
    price: 'Seedance 2.5 ≈1.51 元/秒',
  },
  vidu: {
    submit: 'POST https://api.vidu.cn/ent/v2/text2video',
    poll: 'GET https://api.vidu.cn/ent/v2/tasks/{id}/creations',
    auth: 'Token',
    price: '0.375–0.625 元/秒',
  },
}

/** 二期契约：提交视频任务，返回 { taskId, provider, status }。 */
export async function submitVideo(_prompt, _options) {
  throw new VideoNotEnabled('视频生成尚未启用（v0.1 只做文生图）；契约与端点已就绪，见 VIDEO_ENDPOINTS')
}

/** 二期契约：查询任务，返回 { status, videoUrl?, error? }。 */
export async function pollVideo(_taskId, _provider) {
  throw new VideoNotEnabled('视频生成尚未启用（v0.1 只做文生图）')
}
