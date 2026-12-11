# 智谱视觉接入与视觉模型切换 设计

日期：2026-12-11
状态：已与用户确认（方案 A，含全站默认）

## 背景与目标

当前 PDF 索引的视觉解析只有一个来源：硅基流动的 `Qwen/Qwen3.5-4B`。实测该模型对局部区域图需要
59–78 秒，而链路对单次请求的上限是 60 秒（`VISION_REQUEST_TIMEOUT_MS` 默认 60000），导致
`PDF 第1页视觉解析失败：图片区域2：Request timed out.`，一份 6 页文档重试 3 次共耗时 14.5 分钟后失败。

目标：

1. 视觉模型换成 `Qwen/Qwen3-VL-8B-Instruct`（实测区域图 2.19s / 整页 5.20s，文字准确率 100%）。
2. 模型设置里增加「智谱 BigModel」协议选项，**个人设置和全站默认都要有**，用于免费模型
   `glm-4.6v-flash` / `glm-4v-flash`。

## 非目标

- 不做多套配置并存与一键切换（方案 B，已否决）。切换协议时仍需重新填写 API Key。
- 不按模型自动推导 `max_tokens`。智谱 `glm-4v-flash` 上限 1024 的问题靠人工调
  `VISION_OUTPUT_TOKENS` 解决。
- 不改本地 OCR / 版面模型链路（PaddleOCR、PP-DocLayout）。

## 反目标

- 让智谱成为默认供应商，或让现有硅基流动配置在升级后失效。
- 把供应商差异（图片格式、思考开关、token 上限）做成通用适配层——超出本次范围。

## 约束（均为实测确认）

- 智谱接口：`https://open.bigmodel.cn/api/paas/v4`，OpenAI 兼容，`Authorization: Bearer <key>`。
- 智谱**接受** `data:image/png;base64,...` 形式的图片 URL。
- 智谱**接受** `response_format: {"type":"json_object"}`。
- `glm-4v-flash` 的 `max_tokens` 只允许 `[1,1024]`，超过返回 400；`glm-4.6v-flash` 无此限制（128K 上下文）。
- `glm-4.6v-flash` 高峰时段会持续返回 `429 / 1305 该模型当前访问量过大`，连纯文本请求也 429。
- `Qwen/Qwen3-VL-8B-Instruct` **不接受** `enable_thinking` 参数，发送即 400：
  `current model does not support parameter enable_thinking`。

## 方案对比

**A. 协议下拉增加「智谱 BigModel」（选中）**：新增 provider 值 `zhipu`，与现有 dashscope /
siliconflow / openai-compatible 并列，选中后自动填 baseUrl。改动集中在一个枚举、一个白名单、
一个域名白名单和前端下拉，约百行以内。

**B. 多套配置并存 + 一键切换**：把视觉配置从「一条绑定」改成「多套预设 + 当前启用」，切换不重填 Key。
体验更好，但要动表结构、设置页和解析缓存的键，属于中型改动。

用户选择 A，接受「切换时重填 Key」的代价；但要求全站默认也要能选智谱。

## 具体改动

1. `nestjs/src/modules/model-settings/runtime/model-runtime.ts`：`ModelProvider` 增加 `"zhipu"`。
2. `nestjs/src/modules/model-settings/model-settings.service.ts:114`：协议白名单增加 `zhipu`。
3. `nestjs/src/modules/model-settings/model-probe.ts`：
   - `PROVIDER_HOSTS` 增加 `open.bigmodel.cn`（否则全站默认保存被拒）；
   - 更新第 28 行错误文案，加入「智谱」；
   - 收窄 `enable_thinking` 判断，不再用 `/^qwen/i`。
4. `nestjs/src/modules/llm/llm.service.ts:62`：收窄 `enable_thinking` 判断。
   Qwen3-VL 系列不接受该参数，必须排除；Qwen3.5 / 3.6 / 3.8 仍发送。
5. `frontend/src/api/model-settings.ts:4`：`ModelProvider` 增加 `"zhipu"`。
6. `frontend/src/features/settings/ModelSettingsDialog.vue`：
   - 下拉增加「智谱 BigModel」；
   - 切换协议时自动填 `https://open.bigmodel.cn/api/paas/v4`；
   - 第 83 行提示文案加入智谱。
7. 测试：
   - `nestjs/test/model-settings.spec.ts`：保存 `provider: "zhipu"` 的个人与全站绑定均成功；
   - `nestjs/test/model-probe.spec.ts`：`open.bigmodel.cn` 通过 `assertSystemModelUrl`；
     Qwen3-VL 请求体不含 `enable_thinking`，Qwen3.5 含；
   - `nestjs/test/model-routing.spec.ts` 或 `qwen-models.spec.ts`：视觉调用对 Qwen3-VL 不发送
     `enable_thinking`。

## 视觉模型切换（运维动作，非代码）

- 模型设置（个人或全站）视觉绑定改为：协议硅基流动，模型 `Qwen/Qwen3-VL-8B-Instruct`。
- 换模型后旧解析缓存自动失效：缓存 profile 已把模型名与 baseUrl 算进键
  （`pdf-visual.service.ts` 的 `profile()`）。
- 失败任务 237 需要重新触发：`POST /api/documents/43/reindex`（或删除文档后重传，
  因为同一文件会命中上传幂等键）。

## 留给实施者

- `enable_thinking` 的收窄方式：建议提一个具名判断（例如
  `supportsThinkingSwitch(model)`），同时供 `llm.service.ts` 与 `model-probe.ts` 使用，
  避免两处正则再次漂移。
- 全站默认保存智谱时，`assertSystemModelUrl` 的端口/查询串/认证信息校验保持不变。
