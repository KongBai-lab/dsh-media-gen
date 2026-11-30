# dsh-media-gen

DSH（DeepSeek Harness）生图插件：**智谱**（GLM-Image / CogView-3-Flash / CogView-4）+ **火山方舟**（Seedream 4.0 / 5.0-lite / 5.0-pro）。

提供两个工具：

| 工具 | 作用 |
|---|---|
| `media_list_models` | 列出模型、价格、提示词语言、Key 状态，用于选型 |
| `media_generate_image` | 按结构化提示词生成图片，落盘后返回路径 |

版本：`0.1.7`（2026-11-30）

---

## 设计要点：图片内容块必须用 `attachment` 字段

DSH 的「工具结果图片内容块」契约是：

```js
{ type: 'image', attachment: { attachmentId, mediaType, bytes, width, height, name? } }
```

**0.1.0–0.1.4 的 bug**：`lib/index.js` 的 `output.render` 曾把字段名写成 `ref`：

```js
{ type: 'image', ref: image }   // 错误
```

后果是灾难性的：

- LLM 请求投影 `prepareImages()`/计价读的是 `block.attachment`，遇到 `ref` 块抛 `TypeError`；
- 该异常被 `dsh-llm-deepseek` 的 `generate()` 兜底包装成 `LlmError("DeepSeek Messages transport failed", "TRANSPORT")`；
- 畸形块被**持久化进会话历史**，之后每次请求都复现 → 重试 5 次全败（毫秒级本地抛错）、重启也救不回，只能弃用该会话。

2026-10-20 与 2026-10-21 两次「生图后会话卡死」都是这一个原因，不是网络、也不是「图片本身不能进上下文」。
`read_image`（核心工具）一直用 `attachment`，所以读图实验从不复现。

**0.1.5 修复**：`render` 改为 `{ type: 'image', attachment: image }`，并在产块前校验 `attachmentId`。

**0.1.6 增强（2026-11-09）**：
- `index.js` 给两个工具补 `timeoutMs`（生图 300s / 列模型 30s）——**此项需重启 DSHM 生效**；
- `impl.js` 把 `exec.signal` 贯通到全部 HTTP 请求（`fetchWithTimeout` / `postJson` / `download`）：工具被取消或超时时立即中止网络请求；生成循环每张前检查 abort，AbortError 向上抛由框架处理；
- 结构化错误码：失败返回 `code` 字段（`E_BAD_MODEL` / `E_NO_KEY` / `E_GENERATE_FAILED`），单张失败信息附 `[code=HTTP_xxx|E_PROVIDER]`，成功返回 `code: null` + `errorCodes[]`，便于上层判断与重试；
- 图片块契约不变：仍为 `{ type:'image', attachment }`（禁止 `ref`）。

### 附件预算

- 单次 ≤6 张、总字节 <1 MB：以图片附件返回，模型可直接看到；
- 超出预算或 `saveImage` 登记失败：只返回文件路径（不产 image block）；
- 每个 ref 都校验形状，缺 `attachmentId` 的块不会进入结果。

注意：`render` 定义在 `lib/index.js`，注册后固化；**只改 `impl.js` 不会更新已注册的工具投影**。

### 未重启窗口的兼容补丁（0.1.5 起）

`impl.js` 每次调用都会检查 `index.js` 的 mtime 是否晚于本进程启动时间：

- 是（改了源码但还没重启）：`defineTool` 返回的工具定义对象未冻结，`impl.js` 会通过
  `ctx.get('tools').get('media_generate_image')` 拿到同一引用，**就地替换 `output.render`** 为新契约，
  本次调用立即生效，不会写出畸形块；
- 否（已重启或没改过）：不打补丁，由 `index.js` 源码里的 `render` 接管。

补丁失败时（拿不到定义等）自动退回「只回路径」，保证不会写坏会话。

---

## 目录结构

```
dsh-media-gen/
├── package.json
├── README.md
├── LICENSE
└── lib/
    ├── index.js   # 薄壳：Config + 工具注册（改动需重启 DSHM）
    ├── impl.js    # 实现：Key 读取、provider 调用、落盘（热加载，改完即生效）
    └── video.js   # 视频契约（二期预留，不注册工具）
```

**热加载规则**：

- 改 `lib/impl.js`：**不用重启**，下次调用自动加载（`import(./impl.js?t=...)`）；
- 改 `lib/index.js`（工具名/参数/schema/描述/**图片块 render**）：**需要重启** DSHM。特别注意 `output.render` 是注册时固化的闭包，改它不重启不生效。

### 开发工作流（本机双份）

本机有两份代码：

| 副本 | 路径 | 作用 |
|---|---|---|
| 运行副本 | `$DSH_HOME/profiles/ondevice/node_modules/dsh-media-gen` | DSH 实际加载 |
| 源码副本 | 本目录（工作区 `plugins/dsh-media-gen`） | 版本管理 / 发布 |

改代码顺序：**先改运行副本**（`impl.js` 立即生效，便于验证）→ 验证通过后同步到源码副本。两份当前 md5 一致，版本 `0.1.6`。

---

## 安装与挂载（本机现状）

插件通过**用户层 patch + profile/node_modules** 挂载，不经过安装器。

1. 把整个包放到：

   ```
   $DSH_HOME/profiles/ondevice/node_modules/dsh-media-gen
   ```

2. 在 `$DSH_HOME/cordis.patch.yml` 里加一行 insert：

   ```yaml
   - insert:
       - id: media-gen
         name: 'dsh-media-gen'
   ```

3. 重启一次 DSHM（首次挂载必须；之后只改 `impl.js` 不需要）。

注意：

- **不要**写 `profiles/ondevice/cordis.patch.yml` —— profile patch 分两段：**core seed 段**每次启动被重写；**carry 段**（种子没有的顶层键，含个人配置）持久保留。用户层插件挂载仍必须写 `$DSH_HOME/cordis.patch.yml`（本插件的方式），不要写 profile 层；
- 用户层 patch 在 `$DSH_HOME/cordis.patch.yml`，重启后保留；
- 本方式下「设置 → 插件」**不会**显示配置项，Key 用文件/环境变量（见下）。

---

## Key 配置

优先级（从高到低）：

1. 插件 `Config`（只有正式安装、设置页可见时才用得上）；
2. `media-gen.keys.txt`；
3. `media-gen.keys.json`；
4. 环境变量 `ZHIPU_API_KEY` / `ARK_API_KEY`。

Key 文件按以下顺序查找，第一个非空的生效：

```
media-gen.keys.txt（工作区根）
media-gen.keys.json（工作区根）
$DSH_HOME/media-gen.keys.json
```

`media-gen.keys.txt` 格式（等号后直接粘贴完整 Key，不要引号）：

```
zhipu=你的智谱Key
ark=你的火山方舟Key
```

也可以只配一家（另一家留空）。Key 文件不会进入对话记录；不要提交到公开仓库。

---

## 模型与能力

> 以下为公开参考价，实际以厂商控制台为准。

| key | 平台 | 价格 | 说明 |
|---|---|---|---|
| `glm-image` | 智谱 | ¥0.1/次 | 中文海报、文字密集场景最强 |
| `cogview-3-flash` | 智谱 | 免费 | 画风稳、控制力弱，适合草图/验证 |
| `cogview-4` | 智谱 | ¥0.06/次 | 免费档之上的细节档 |
| `seedream-4.0` | 火山 | ¥0.2/张 | 2K，性价比 4K 之一（参考图本期未接） |
| `seedream-5.0-lite` | 火山 | ¥0.22/张 | 3K，性价比档 |
| `seedream-5.0-pro` | 火山 | ¥0.3/张 | 4K，画质最高档 |

**参数能力**：

| 参数 | 是否支持 | 说明 |
|---|---|---|
| `prompt` | ✅ | 智谱中文优先；Seedream 中文/英文均可 |
| `model` | ✅ | 缺省用 Config.defaultModel（`glm-image`） |
| `aspect` | ✅ | 1:1 / 2:3 / 3:4 / 4:3 / 16:9 / 9:16 |
| `count` | ✅ | 1–4，**逐张调用、按张计费**；文件名自动加 `-1`/`-2` 防覆盖 |
| `seed` | ❌ | 智谱无此参数；火山 Seedream 4.x/5.x 的 seed **官方不生效** |
| `negative` | ❌ | 两家均无此参数；负面约束请写进正向 prompt |

传了不支持的参数不会报错，结果里会明确提示：

```
注意：cogview-3-flash 不支持 seed / negative，已忽略（负面约束请写进正向 prompt）。
```

尺寸（`ASPECTS`）：

| 比例 | 像素 |
|---|---|
| 1:1 | 1024×1024 |
| 2:3 | 1024×1536 |
| 3:4 | 960×1280 |
| 4:3 | 1280×960 |
| 16:9 | 1536×864 |
| 9:16 | 864×1536 |

---

## 适用场景 / 不适用场景

**适用**（生成式图片，靠模型「画」）：

- 照片感 / 插画 / 图标 / 封面等氛围与画风向的图；
- 提示词能描述清楚、对精确数值和排版不敏感的图。

**不适用**（改用专用 skill，精确可控）：

- 教学数据图 / 论文插图 → `scifig`（坐标轴、误差棒、色板可精确控制，符合出版规范）；
- 图表 / 流程图 → `diagram`（JSON 声明式，16 种数据图 + 3 种装饰）；
- 海报 / 长图的排版 → `poster`（声明式骨架 + 主题，靠排版而不是模型画字）。

**使用前先判断**：2026-11-03 之后本插件在 48h 窗口内 0 次调用（生图不是高频刚需）；能用现有截图、示意图或排版工具完成时不要生图，避免无谓计费与在长会话里堆图。

---

## 输出

- 默认写到工作区 `generated/`（Config `outputDir` 可改），文件名 = `提示词 slug-模型key-宽x高[-序号].扩展名`；
- 扩展名按**文件头魔数**判断（部分 API 的 content-type 与字节不一致）；
- 返回结构：`{ summary, files, images, model, provider, width, height, seed, cost, prompt, attached, totalBytes }`；`images` 是 `attachment ref` 数组（预算内且登记成功时非空）。

---

## 视频（二期）

`lib/video.js` 只放契约，**不注册工具**：

- `submitVideo(prompt, options)` → `{ taskId, provider, status }`
- `pollVideo(taskId, provider)` → `{ status, videoUrl?, error? }`
- `VIDEO_ENDPOINTS` 已登记智谱/百炼/可灵/方舟/Vidu 的 submit、poll URL 与鉴权方式。

接入时的流程：提交 → 拿 task_id → 用 DSH 的后台 job 轮询 → 下载落到工作区。

---

## 分发与信任边界

- 插件运行在 **DSH Host 进程内，无沙箱**：能读会话记录、凭证、工作区全部文件。只安装/分发**自己审过**的代码。
- 通过官方安装器安装注意两个已知缺陷（2026-10 实测）：
  1. 版本解析会装 `latest`，忽略 `@版本` / `@tag`；
  2. 没有 `dsh.bundle` 字段的包「只落 node_modules、不登记为 profile 层」，装了不会加载。
- 因此当前推荐：**手工挂载**（本文档方式）或打成 bundle 型插件；不要用 profile patch 手写行作为分发载体（core seed 段每次启动被重写；carry 段虽能持久保留，但不适合作为分发载体）。

---

## 已知限制

- 只接智谱 + 火山；OpenAI / 百炼 / 硅基流动等未接（其他厂商实现）；
- 无参考图 / 图生图；
- 无 seed / negative；
- 视频未启用；
- 用户层挂载 → 设置页无配置入口。

## 发布清单（GitHub / 分享前）

- [ ] `package.json` 版本号与 `lib/impl.js` 的 `implVersion` 保持一致；
- [ ] 工具结果 image 块必须是 `{ type:'image', attachment }`，禁止 `ref`（见上节，2026-10-21 事故）；
- [ ] 确认工作区里的 `media-gen.keys.*` 与 `generated/` 不会被提交（见 `.gitignore`）；
- [ ] 确认代码与 patch 文件里没有明文 Key；
- [ ] 选择分发形态：手工挂载（本文档）或 bundle 型（`dsh.bundle` 字段，安装后需重启）；
- [ ] README 保留「插件在 Host 进程内运行、无沙箱」的信任提示。

## 版权与免责声明

- 代码以 **MIT License** 发布（见 `LICENSE`）。
- 模型名称与商标归智谱 AI、火山引擎各自所有者；本项目与两家公司无隶属、合作或背书关系。
- 模型列表与价格为公开参考信息，可能随厂商调整；以厂商控制台与官方文档为准。
- 使用本插件调用厂商 API 需自备 Key，并遵守厂商服务条款与计费规则；本仓库不包含、不分发任何 Key。
- 生成图片的版权、使用范围与合规责任由厂商条款及使用者承担；请勿生成侵权、真人肖像或违法内容。
- 本项目不收集用户数据；Key 仅在本机进程内读取，请自行保护 key 文件权限。
