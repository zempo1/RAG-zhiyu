<template>
  <div class="chat-wrapper">
    <div v-if="readOnly" class="chat-status">来源知识库已删除，此会话仅可查看。</div>
    <div v-else class="chat-status">
      {{ knowledgeBaseId ? "支持通用回答与知识库问答" : "请先选择知识库" }}
    </div>
    <QuestionSources
      :knowledge-base-id="knowledgeBaseId"
      v-model:document-ids="selectedDocumentIds"
      :disabled="loading || readOnly"
    />
    <div class="messages-viewport">
      <div class="messages-container" ref="messagesContainer" @scroll.passive="updateScrollState">
        <div ref="messagesContent" class="messages-content">
          <div v-if="messages.length === 0" class="empty-state">
            <div class="logo-container">
              <div class="logo" aria-hidden="true">屿</div>
            </div>
            <h1>知屿 · Islet</h1>
            <p class="subtitle">让每一份知识，都有自己的归处。</p>
          </div>

          <div v-for="(msg, index) in messages" :key="index" class="message-row" :class="msg.role">
            <div class="message-content-wrapper">
              <div v-if="msg.role === 'user'" class="user-message">
                <div class="user-message-bubble">
                  <div class="user-content">{{ msg.content }}</div>
                  <div v-if="msg.retrievalContext" class="message-scope">
                    {{ scopeLabel(msg.retrievalContext) }}
                  </div>
                </div>
                <div class="user-message-meta">
                  <time
                    v-if="msg.createdAt"
                    class="user-message-time"
                    :datetime="msg.createdAt"
                    :title="formatMessageDateTime(msg.createdAt)"
                  >
                    {{ formatMessageTime(msg.createdAt) }}
                  </time>
                  <button
                    type="button"
                    class="copy-message-btn"
                    :class="{ 'is-copied': copiedMessageIndex === index }"
                    :aria-label="copiedMessageIndex === index ? '已复制' : '复制消息'"
                    :title="copiedMessageIndex === index ? '已复制' : '复制消息'"
                    @click="copyUserMessage(msg, index)"
                  >
                    <el-icon aria-hidden="true">
                      <Check v-if="copiedMessageIndex === index" />
                      <CopyDocument v-else />
                    </el-icon>
                  </button>
                </div>
              </div>
              <div v-else class="message-text">
                <div
                  v-if="msg.role === 'assistant'"
                  v-html="
                    renderMarkdown(
                      msg.content,
                      (msg.citations || []).map((c) => c.number),
                    )
                  "
                  @click="handleCitationClick($event, msg)"
                  class="markdown-body"
                ></div>

                <GenerationStatus
                  v-if="msg.role === 'assistant' && msg.loading"
                  :stage="msg.stage || 'connecting'"
                  :has-content="!!msg.content"
                  :summary="progressLabel(msg)"
                  :background="!!activeTask && index === messages.length - 1"
                  :reconnecting="taskConnectionError && index === messages.length - 1"
                />
                <p
                  v-if="
                    msg.taskError || (cancelError && msg.loading && index === messages.length - 1)
                  "
                  class="task-error"
                  role="alert"
                >
                  {{ msg.taskError || cancelError }}
                </p>
                <AgentTimeline v-if="messageSteps(msg).length" :steps="messageSteps(msg)" />
                <p v-if="msg.cancelNotice && !msg.loading" class="interrupted-label" role="status">
                  {{ msg.cancelNotice }}
                </p>
                <!-- <details v-if="msg.citations?.length" class="retrieved-sources">
                  <summary>参考段落（{{ msg.citations.length }}）</summary>
                  <button
                    v-for="source in msg.citations"
                    :key="source.number"
                    type="button"
                    @click="openCitation(source)"
                  >
                    [{{ source.number }}] {{ source.filename }} ·
                    {{
                      source.sectionTitle || source.location?.heading || source.text.slice(0, 45)
                    }}
                  </button>
                </details> -->
               <!-- <button
                  v-if="msg.role === 'assistant' && (msg.retrievalRunId || msg.diagnostics?.runId)"
                  class="debug-trigger"
                  @click="debugRunId = Number(msg.retrievalRunId || msg.diagnostics?.runId)"
                >
                  查看检索过程
                </button> -->
                <span
                  v-if="
                    msg.generationStatus === 'interrupted' && !msg.cancelNotice && !msg.taskError
                  "
                  class="interrupted-label"
                  >生成已中断，内容可能不完整</span
                >
              </div>
            </div>
          </div>
        </div>
      </div>
      <button
        v-if="showScrollToBottom"
        class="scroll-to-bottom"
        type="button"
        aria-label="回到底部"
        title="回到底部"
        @click="scrollToBottom()"
      >
        <el-icon aria-hidden="true"><Bottom /></el-icon>
      </button>
    </div>

    <div class="input-container">
      <div class="input-wrapper">
        <div class="input-box">
          <textarea
            v-model="input"
            placeholder="发送消息..."
            @keydown.enter.prevent="handleEnter"
            :disabled="loading || readOnly || !knowledgeBaseId"
            rows="1"
            ref="textareaRef"
          ></textarea>
          <button
            class="send-btn"
            type="button"
            :aria-label="composerActionLabel"
            :title="composerActionLabel"
            :disabled="
              loading
                ? !canStopGeneration || canceling || stopRequested
                : !input.trim() || readOnly || !knowledgeBaseId
            "
            @click="loading ? stopGeneration() : sendMessage()"
          >
            <el-icon aria-hidden="true">
              <svg v-if="loading" viewBox="0 0 24 24" fill="currentColor">
                <rect x="5" y="5" width="14" height="14" rx="2" />
              </svg>
              <Promotion v-else />
            </el-icon>
          </button>
        </div>
      </div>
    </div>

    <RetrievalDebug :run-id="debugRunId" @close="debugRunId = null" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, nextTick, watch, onMounted, onBeforeUnmount } from "vue";
import { Bottom, Check, CopyDocument, Promotion } from "@element-plus/icons-vue";
import { renderMarkdown } from "../../utils/markdown";
import {
  getChatHistory,
  sendStreamChat,
  type QaMode,
  type RetrievalContext,
  type AcceptedAnswer,
} from "../../api/chat";
import { getTask, cancelTask, type ProcessingTask } from "../../api/knowledge-bases";
import AgentTimeline from "./AgentTimeline.vue";
import { getAgentProgress, mergeAgentSteps, type AgentStep } from "../../utils/agent-progress";
import QuestionSources from "./QuestionSources.vue";
import GenerationStatus from "./GenerationStatus.vue";
import RetrievalDebug from "./RetrievalDebug.vue";
import { useToast } from "../../composables/useToast";
import { type Citation } from "../../api/knowledge-bases";
import { copyText } from "../../utils/clipboard";
import { formatMessageDateTime, formatMessageTime } from "../../utils/message-time";

interface Message {
  agentSteps?: AgentStep[];
  cancelNotice?: string;
  taskError?: string;
  role: "user" | "assistant";
  content: string;
  createdAt?: string | null;
  loading?: boolean;
  stage?: string;
  citations?: Citation[];
  sources?: Citation[];
  generationStatus?: string;
  retrievalContext?: RetrievalContext;
  retrievalRunId?: number;
  diagnostics?: Record<string, any>;
}

const props = defineProps<{ knowledgeBaseId: number | null }>();
const emit = defineEmits(["chat-created", "history-loaded", "open-source", "availability-change"]);
const readOnly = ref(false);
const selectedDocumentIds = ref<number[]>([]),
  debugRunId = ref<number | null>(null);
const activeTask = ref<ProcessingTask | null>(null),
  taskConnectionError = ref(false);
const canceling = ref(false),
  stopRequested = ref(false),
  cancelError = ref("");
const messageSteps = (message: Message) =>
  getAgentProgress(message.diagnostics)?.steps ?? message.agentSteps ?? [];
const canCancelTask = computed(
  () =>
    !!activeTask.value?.agentProgress ||
    !!messages.value.at(-1)?.retrievalRunId ||
    !!messageSteps(messages.value.at(-1) || { role: "assistant", content: "" }).length,
);
const canStopGeneration = computed(() => !activeTask.value || canCancelTask.value);
const composerActionLabel = computed(() =>
  !loading.value
    ? "发送消息"
    : canceling.value || stopRequested.value
      ? "正在停止"
      : activeTask.value
        ? "停止后台任务"
        : "停止生成",
);
let taskTimer: ReturnType<typeof setTimeout> | undefined;
const modeLabels: Record<QaMode, string> = {
  auto: "自动判断",
  general: "通用回答",
  search: "知识问答",
  overview: "全文概览",
  compare: "文档比较",
};
const scopeLabel = (context: RetrievalContext) =>
  context.mode === "general"
    ? "通用回答"
    : modeLabels[context.mode || "auto"] +
      " · " +
      (context.documentIds?.length
        ? "所选 " + context.documentIds.length + " 份文档"
        : "全部可用文档");
const taskLabel = (task: ProcessingTask) =>
  (({ queued: "等待处理", retrying: "正在重试", running: "正在处理" })[task.status] || task.stage) +
  (task.total != null ? " · " + task.completed + "/" + task.total : "");
const progressLabel = (message: Message) => {
  if (activeTask.value && message === messages.value.at(-1)) {
    if (taskConnectionError.value) return "暂时无法更新进度，正在重试…";
    if (canceling.value || stopRequested.value) return "正在停止后台任务…";
    if (["queued", "retrying"].includes(activeTask.value.status))
      return taskLabel(activeTask.value);
    return messageSteps(message).at(-1)?.summary || taskLabel(activeTask.value);
  }
  return message.content ? undefined : messageSteps(message).at(-1)?.summary;
};
function stopTaskPolling() {
  if (taskTimer) clearTimeout(taskTimer);
  taskTimer = undefined;
  activeTask.value = null;
  taskConnectionError.value = false;
}
function restoreContext(rows: Message[]) {
  const context = [...rows]
    .reverse()
    .find((m) => m.role === "user" && m.retrievalContext)?.retrievalContext;
  if (context) {
    selectedDocumentIds.value = [...(context.documentIds || [])];
  }
}
function pollTask(task: ProcessingTask, taskChatId: number, currentEpoch: number) {
  canceling.value = false;
  stopRequested.value = false;
  cancelError.value = "";
  activeTask.value = task;
  loading.value = true;
  if (!messages.value.at(-1)?.loading)
    messages.value.push({ role: "assistant", content: "", loading: true });
  const applyProgress = (result: ProcessingTask) => {
    const message = messages.value.at(-1);
    if (message?.role !== "assistant") return;
    if (result.agentProgress) {
      message.agentSteps = mergeAgentSteps(
        message.agentSteps || [],
        result.agentProgress.steps || [],
      );
      message.diagnostics = {
        ...message.diagnostics,
        agent: { ...result.agentProgress, steps: message.agentSteps },
      };
    }
    if (result.qaResult?.retrievalRunId) message.retrievalRunId = result.qaResult.retrievalRunId;
  };
  applyProgress(task);
  const tick = async () => {
    if (currentEpoch !== epoch) return;
    try {
      const result = await getTask(task.id, true);
      if (currentEpoch !== epoch) return;
      activeTask.value = result;
      applyProgress(result);
      taskConnectionError.value = false;
      if (["completed", "partial_failed"].includes(result.status)) {
        const history: any = await getChatHistory(taskChatId);
        if (currentEpoch !== epoch) return;
        messages.value = history.messages || [];
        readOnly.value = !!history.readOnly;
        restoreContext(messages.value);
        stopTaskPolling();
        loading.value = false;
        const next = history.pendingTasks?.[0];
        if (next) pollTask(next, taskChatId, currentEpoch);
        await scrollToBottom(true, false);
        return;
      }
      if (["failed", "canceled"].includes(result.status)) {
        const message = messages.value.at(-1);
        if (message?.role === "assistant" && message.loading) {
          if (result.status === "canceled") {
            message.cancelNotice = "后台任务已停止，已获取的来源仍可查看。";
          } else message.taskError = result.error || "后台问答任务未完成，可稍后重试。";
          message.loading = false;
          message.generationStatus = "interrupted";
        }
        stopTaskPolling();
        loading.value = false;
        return;
      }
    } catch (error: any) {
      if (currentEpoch !== epoch) return;
      if ([401, 403, 404].includes(error?.response?.status)) {
        const message = messages.value.at(-1);
        if (message?.role === "assistant") {
          message.loading = false;
          message.taskError = "无法继续读取此后台任务，请重新打开会话确认状态。";
        }
        stopTaskPolling();
        loading.value = false;
        return;
      }
      taskConnectionError.value = true;
    }
    if (currentEpoch === epoch) taskTimer = setTimeout(tick, 2000);
  };
  void tick();
}
async function stopGeneration() {
  if (canceling.value || stopRequested.value) return;
  const currentEpoch = epoch;
  const task = activeTask.value;
  if (!task) {
    streamAbort?.abort();
    const message = messages.value.at(-1);
    if (message?.role === "assistant") {
      message.loading = false;
      message.generationStatus = "interrupted";
      message.cancelNotice = "已停止生成，已获取的来源仍可查看。";
    }
    loading.value = false;
    return;
  }
  canceling.value = true;
  cancelError.value = "";
  try {
    await cancelTask(task.id, true);
    if (currentEpoch !== epoch || activeTask.value?.id !== task.id) return;
    stopRequested.value = true;
  } catch {
    if (currentEpoch === epoch) cancelError.value = "停止失败，后台任务仍在运行，可重试。";
  } finally {
    if (currentEpoch === epoch) canceling.value = false;
  }
}
const openCitation = (source: Citation) =>
  emit("open-source", {
    documentId: source.documentId,
    versionId: source.versionId,
    citation: source,
  });
let streamAbort: AbortController | undefined;
let historyAbort: AbortController | undefined;
let epoch = 0;
const handleCitationClick = (event: MouseEvent, message: Message) => {
  const button = (event.target as HTMLElement).closest("[data-citation]");
  if (button) {
    const source = message.citations?.find(
      (c) => c.number === Number(button.getAttribute("data-citation")),
    );
    if (source) openCitation(source);
  }
};

const toast = useToast();

const messages = ref<Message[]>([]);
const copiedMessageIndex = ref<number | null>(null);
let copiedTimer: ReturnType<typeof setTimeout> | undefined;

function clearCopiedState() {
  if (copiedTimer) clearTimeout(copiedTimer);
  copiedTimer = undefined;
  copiedMessageIndex.value = null;
}

async function copyUserMessage(message: Message, index: number) {
  const copied = await copyText(message.content);
  if (!copied) {
    toast.error("复制失败，请手动选择文本复制");
    return;
  }
  clearCopiedState();
  copiedMessageIndex.value = index;
  toast.success("已复制");
  copiedTimer = setTimeout(() => {
    if (copiedMessageIndex.value === index) {
      copiedMessageIndex.value = null;
      copiedTimer = undefined;
    }
  }, 1800);
}

const input = ref("");
const loading = ref(false);
const chatId = ref<number | null>(null);
const messagesContainer = ref<HTMLElement | null>(null);
const messagesContent = ref<HTMLElement | null>(null);
const showScrollToBottom = ref(false);
const followingBottom = ref(true);
let resizeObserver: ResizeObserver | undefined;
const textareaRef = ref<HTMLTextAreaElement | null>(null);

onMounted(() => {
  resizeObserver = new ResizeObserver(() => {
    if (followingBottom.value) void scrollToBottom(true, false);
    else updateScrollState();
  });
  if (messagesContainer.value) resizeObserver.observe(messagesContainer.value);
  if (messagesContent.value) resizeObserver.observe(messagesContent.value);
});

const updateScrollState = () => {
  const el = messagesContainer.value;
  if (!el) return;
  const nearBottom = el.scrollHeight - el.clientHeight - el.scrollTop <= 80;
  followingBottom.value = nearBottom;
  showScrollToBottom.value = !nearBottom;
};

const scrollToBottom = async (instant = false, force = true) => {
  if (force) followingBottom.value = true;
  await nextTick();
  if (!force && !followingBottom.value) return;
  const el = messagesContainer.value;
  if (el) {
    el.scrollTo({
      top: el.scrollHeight,
      behavior:
        instant || window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? ("instant" as ScrollBehavior)
          : "smooth",
    });
    if (instant) updateScrollState();
  }
};

const adjustTextareaHeight = () => {
  if (textareaRef.value) {
    textareaRef.value.style.height = "auto";
    textareaRef.value.style.height = Math.min(textareaRef.value.scrollHeight, 200) + "px";
  }
};

const loadHistory = async (id: number) => {
  if (chatId.value === id && historyAbort && !historyAbort.signal.aborted) return;
  historyAbort?.abort();
  const controller = new AbortController();
  historyAbort = controller;
  streamAbort?.abort();
  stopTaskPolling();
  const currentEpoch = ++epoch;
  canceling.value = false;
  stopRequested.value = false;
  cancelError.value = "";
  chatId.value = id;
  loading.value = true;
  clearCopiedState();
  messages.value = [];
  try {
    const data: any = await getChatHistory(id, controller.signal);
    if (currentEpoch !== epoch) return;
    messages.value = data.messages || [];
    restoreContext(messages.value);
    readOnly.value = !!data.readOnly;
    emit("history-loaded", data.knowledgeBaseId);
    const pending = data.pendingTasks?.[0];
    if (pending) pollTask(pending, id, currentEpoch);
  } catch (e) {
    if (controller.signal.aborted || currentEpoch !== epoch) return;
    console.error(e);
    toast.error("加载聊天记录失败");
  } finally {
    if (historyAbort === controller) historyAbort = undefined;
    if (currentEpoch === epoch && !activeTask.value) loading.value = false;
    scrollToBottom(true);
  }
};

const reset = () => {
  historyAbort?.abort();
  streamAbort?.abort();
  epoch++;
  canceling.value = false;
  stopRequested.value = false;
  cancelError.value = "";
  stopTaskPolling();
  selectedDocumentIds.value = [];
  debugRunId.value = null;
  loading.value = false;
  readOnly.value = false;
  chatId.value = null;
  clearCopiedState();
  messages.value = [];
  followingBottom.value = true;
  showScrollToBottom.value = false;
  input.value = "";
  if (textareaRef.value) textareaRef.value.style.height = "auto";
};

interface ExternalQuestionOptions {
  documentIds: number[];
  mode: QaMode;
  quizContext?: { attemptId: number; questionId: string };
}
async function sendExternalQuestion(
  question: string,
  options: ExternalQuestionOptions,
): Promise<boolean> {
  if (loading.value || !props.knowledgeBaseId || !question.trim()) return false;
  // Deleted-library history is read-only. Start a writable conversation without discarding the draft.
  if (readOnly.value) {
    const draft = input.value,
      sources = [...selectedDocumentIds.value];
    reset();
    input.value = draft;
    selectedDocumentIds.value = sources;
  }
  void sendMessage({ question, ...options });
  return true;
}
defineExpose({ loadHistory, reset, sendExternalQuestion });
watch(
  [loading, readOnly],
  ([isLoading, isReadOnly]) => {
    emit("availability-change", { loading: isLoading, readOnly: isReadOnly });
  },
  { immediate: true },
);

watch(input, () => {
  adjustTextareaHeight();
});

const handleEnter = (e: KeyboardEvent) => {
  if (!e.shiftKey) {
    sendMessage();
  }
};

const sendMessage = async (external?: { question: string } & ExternalQuestionOptions) => {
  // Vue click handlers pass a MouseEvent; only our explicit envelope is an external question.
  const supplied = external && typeof external.question === "string" ? external : undefined;
  const question = supplied?.question ?? input.value;
  if (!question.trim() || loading.value || readOnly.value || !props.knowledgeBaseId) return;
  const currentEpoch = ++epoch;
  streamAbort = new AbortController();
  canceling.value = false;
  stopRequested.value = false;
  cancelError.value = "";

  const retrievalContext: RetrievalContext = {
    documentIds: [...(supplied?.documentIds ?? selectedDocumentIds.value)],
    mode: supplied?.mode ?? "auto",
  };
  messages.value.push({
    role: "user",
    content: question,
    retrievalContext,
    createdAt: new Date().toISOString(),
  });
  if (!supplied) {
    input.value = "";
    if (textareaRef.value) textareaRef.value.style.height = "auto";
  }

  loading.value = true;
  const aiMsgIndex = messages.value.push({ role: "assistant", content: "", loading: true }) - 1;

  await scrollToBottom(true);

  let recoverableTask: AcceptedAnswer | undefined;
  await sendStreamChat(
    {
      question,
      chatId: chatId.value,
      knowledgeBaseId: props.knowledgeBaseId,
      ...(retrievalContext.documentIds?.length
        ? { documentIds: retrievalContext.documentIds }
        : {}),
      mode: retrievalContext.mode,
      ...(supplied?.quizContext ? { quizContext: supplied.quizContext } : {}),
      requestId: crypto.randomUUID(),
    },
    {
      onTaskStarted: (task) => {
        if (currentEpoch !== epoch) return;
        recoverableTask = task;
        chatId.value = task.chatId;
        emit("chat-created", task.chatId);
      },
      onAgentStep: (step) => {
        if (currentEpoch !== epoch) return;
        const message = messages.value[aiMsgIndex];
        message.agentSteps = mergeAgentSteps(message.agentSteps || [], [step]);
        message.retrievalRunId = step.runId;
        void scrollToBottom(true, false);
      },
      onStatus: (stage) => {
        if (currentEpoch === epoch) messages.value[aiMsgIndex].stage = stage;
      },
      onMessage: (token) => {
        if (currentEpoch !== epoch) return;
        messages.value[aiMsgIndex].content += token;
        void scrollToBottom(true, false);
      },
      onChatId: (id) => {
        if (currentEpoch !== epoch) return;
        chatId.value = id;
        emit("chat-created", id);
      },
      onAccepted: (accepted: AcceptedAnswer) => {
        if (currentEpoch !== epoch) return;
        chatId.value = accepted.chatId;
        emit("chat-created", accepted.chatId);
        messages.value[aiMsgIndex].retrievalRunId =
          accepted.retrievalRunId || messages.value[aiMsgIndex].retrievalRunId;
        pollTask(
          {
            id: accepted.taskId,
            status: "queued",
            stage: "queued",
            completed: 0,
            total: null,
          } as ProcessingTask,
          accepted.chatId,
          currentEpoch,
        );
      },
      onSources: (sources) => {
        if (currentEpoch === epoch) messages.value[aiMsgIndex].sources = sources;
      },
      onCitations: (citations) => {
        if (currentEpoch === epoch) messages.value[aiMsgIndex].citations = citations;
      },
      onDone: (final) => {
        if (currentEpoch !== epoch) return;
        recoverableTask = undefined;
        Object.assign(messages.value[aiMsgIndex], {
          content: final.answer,
          citations: final.citations,
          generationStatus: final.generationStatus,
          retrievalRunId: final.retrievalRunId,
          diagnostics: final.diagnostics,
        });
      },
      onError: (err) => {
        if (currentEpoch !== epoch) return;
        if (recoverableTask && !streamAbort?.signal.aborted) {
          pollTask(
            {
              id: recoverableTask.taskId,
              status: "running",
              stage: "reconnecting",
              completed: 0,
              total: null,
            } as ProcessingTask,
            recoverableTask.chatId,
            currentEpoch,
          );
          return;
        }
        console.error(err);
        toast.error(err instanceof Error ? err.message : "获取响应失败");
        const message = messages.value[aiMsgIndex];
        message.generationStatus = "interrupted";
        // 已确认引用可能已合并多个检索块，中断时优先保留它的完整快照。
        const candidates = new Map(
          [...(message.sources || []), ...(message.citations || [])].map((source) => [
            source.number,
            source,
          ]),
        );
        const used = new Map<number, Citation>();
        message.content = message.content.replace(/\[(\d+)\]/g, (marker, number) => {
          const source = candidates.get(Number(number));
          if (!source) return "";
          used.set(source.number, source);
          return marker;
        });
        message.citations = [...used.values()];
      },
      onFinish: async () => {
        if (currentEpoch !== epoch) return;
        if (activeTask.value) return;
        loading.value = false;
        if (messages.value[aiMsgIndex]) {
          messages.value[aiMsgIndex].loading = false;
        }
        await scrollToBottom(true, false);
      },
    },
    streamAbort.signal,
  );
};
onBeforeUnmount(() => {
  historyAbort?.abort();
  resizeObserver?.disconnect();
  clearCopiedState();
  epoch++;
  stopTaskPolling();
  streamAbort?.abort();
});
</script>

<style lang="scss" src="./Chat.scss" scoped></style>
<style lang="scss" src="./Quality.scss"></style>
<style scoped>
:global(.citation-drawer .el-drawer__body) {
  color: var(--text-primary);
}
:global(.citation-drawer) {
  background: var(--bg-sidebar);
  border-left: 1px solid var(--border-color);
}
:global(.citation-drawer .el-drawer__header) {
  color: var(--text-primary);
  border-bottom: 1px solid var(--border-color);
  margin-bottom: 0;
  padding-bottom: 20px;
}
.chat-status {
  padding: 10px 24px;
  color: var(--text-secondary);
  font-size: 12px;
  border-bottom: 1px solid var(--border-color);
}
.citation-list {
  margin-top: 14px;
  display: flex;
  gap: 7px;
  flex-wrap: wrap;
  align-items: center;
  font-size: 12px;
  color: light-dark(#46566d, #7b8497);
}
.citation-list button,
.retrieved-sources button {
  border: 1px solid light-dark(#c8bbdf, #4c3b69);
  border-radius: 6px;
  padding: 5px 8px;
  background: light-dark(#eae2f7, #262031);
  color: light-dark(#51408a, #d7c8ff);
  cursor: pointer;
  text-align: left;
}
.retrieved-sources {
  margin-top: 12px;
  color: light-dark(#46566d, #7b8497);
  font-size: 12px;
  cursor: pointer;
}
.retrieved-sources button {
  display: block;
  margin-top: 5px;
}
.source-text {
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.8;
  font-family: inherit;
  padding: 18px;
  background: var(--bg-card);
  border: 1px solid var(--border-color);
  border-radius: 10px;
}
.source-location,
.interrupted-label {
  color: light-dark(#80520d, #d5bb90);
  font-size: 12px;
}
.task-error {
  margin: 4px 0 8px;
  color: var(--el-color-danger, light-dark(#9a294c, #ff939b));
  font-size: 13px;
  line-height: 1.6;
}
:deep(.inline-citation) {
  border: 0;
  border-radius: 4px;
  color: light-dark(#51408a, #d7c8ff);
  background: light-dark(#eae2f7, #30243f);
  padding: 0 4px;
  cursor: pointer;
  font: inherit;
}
</style>
