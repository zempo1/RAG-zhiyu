import { Injectable } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { Row, Store } from "../../persistence/store";
import { ApiError } from "../../common/api-error";
import { assertSystemModelUrl, probeModel } from "./model-probe";
import {
  bindingIdentity,
  decryptModelSecret,
  encryptModelSecret,
  environmentBindings,
  MODEL_ROLES,
  ModelBinding,
  ModelProvider,
  ModelRole,
  ModelRuntimeSnapshot,
  normalizedModelUrl,
} from "./runtime/model-runtime";

export interface SaveModelSetting {
  provider: Exclude<ModelProvider, "local">;
  baseUrl: string;
  model: string;
  apiKey?: string;
  dimensions?: number;
  sendDimensions?: boolean;
  confirmEmbeddingChange?: boolean;
}
export interface ModelSettingView extends Omit<ModelBinding, "apiKey" | "custom"> {
  role: ModelRole;
  hasApiKey: boolean;
  canReuseApiKey?: boolean;
  source: "system" | "global" | "custom" | "chat";
}

export interface SystemModelSettingView extends ModelSettingView {
  fallbackModel: string;
  hasOverride: boolean;
}

function modelIdentity(binding: ModelBinding) {
  return bindingIdentity({ ...binding, baseUrl: normalizedModelUrl(binding.baseUrl) });
}

@Injectable()
export class ModelSettingsService {
  constructor(
    private readonly store: Store,
    private readonly config: ConfigService,
  ) {}
  private role(value: string): ModelRole {
    if (!(MODEL_ROLES as readonly string[]).includes(value))
      throw new ApiError(400, "未知模型用途");
    return value as ModelRole;
  }
  private fromRow(row: Row, purpose: string, secrets: boolean): ModelBinding {
    return {
      ...row.binding,
      apiKey: secrets
        ? decryptModelSecret(this.config, row.encryptedApiKey, purpose)
        : row.encryptedApiKey
          ? "configured"
          : undefined,
      custom: true,
    } as ModelBinding;
  }
  private view(role: ModelRole, binding: ModelBinding, source: ModelSettingView["source"]) {
    const { apiKey, custom, ...publicBinding } = binding;
    return { ...publicBinding, role, hasApiKey: !!apiKey, source };
  }
  private async resolveBindings(userId: number, secrets: boolean) {
    const bindings = environmentBindings(this.config);
    const [personal, global] = await Promise.all([
      this.store.list("modelSettings", { userId }),
      this.store.list("systemModelSettings"),
    ]);
    const sources = {} as Record<ModelRole, ModelSettingView["source"]>;
    const inheritedGlobal = new Set<ModelRole>();
    for (const role of MODEL_ROLES) {
      const own =
        personal.find((row) => row.role === role) ||
        (role === "agent" ? personal.find((row) => row.role === "chat") : undefined);
      const shared =
        global.find((row) => row.role === role) ||
        (role === "agent" ? global.find((row) => row.role === "chat") : undefined);
      sources[role] = "system";
      if (own) {
        bindings[role] = this.fromRow(own, `${userId}/${own.role}`, secrets);
        sources[role] = own.role === role ? "custom" : "chat";
      } else if (shared) {
        const next = this.fromRow(shared, `global/${shared.role}`, secrets);
        // A key-only rotation must keep the environment embedding profile and its index identity.
        if (role === "embedding" && modelIdentity(next) === modelIdentity(bindings[role]))
          next.custom = false;
        bindings[role] = next;
        sources[role] = shared.role === role ? "global" : "chat";
        inheritedGlobal.add(role);
      }
    }
    return { snapshot: { userId, bindings }, sources, inheritedGlobal };
  }
  async resolveRuntime(userId: number): Promise<ModelRuntimeSnapshot> {
    return (await this.resolveBindings(userId, true)).snapshot;
  }
  async list(userId: number): Promise<ModelSettingView[]> {
    const { snapshot, sources, inheritedGlobal } = await this.resolveBindings(userId, false);
    return MODEL_ROLES.map((role) => ({
      ...this.view(role, snapshot.bindings[role], sources[role]),
      ...(inheritedGlobal.has(role) ? { canReuseApiKey: false } : {}),
    }));
  }
  private validateBinding(role: ModelRole, input: SaveModelSetting): ModelBinding {
    if (
      !input ||
      !["dashscope", "siliconflow", "openai-compatible", "zhipu"].includes(input.provider) ||
      (role === "rerank" && input.provider === "openai-compatible")
    )
      throw new ApiError(400, "请选择有效的模型接口协议");
    const model = typeof input.model === "string" ? input.model.trim() : "";
    if (!model || model.length > 255)
      throw new ApiError(400, "请输入有效的模型名称（最多255字符）");
    let baseUrl: string;
    try {
      if (typeof input.baseUrl !== "string" || input.baseUrl.length > 2048) throw new Error();
      baseUrl = normalizedModelUrl(input.baseUrl.trim());
    } catch {
      throw new ApiError(400, "请输入有效的 HTTP(S) API 地址，不含认证信息、查询参数和片段");
    }
    if (
      input.apiKey !== undefined &&
      (typeof input.apiKey !== "string" || input.apiKey.length > 4096)
    )
      throw new ApiError(400, "API Key 格式无效");
    const binding: ModelBinding = { provider: input.provider, model, baseUrl };
    if (role === "embedding") {
      if (
        !Number.isSafeInteger(input.dimensions) ||
        input.dimensions! < 1 ||
        input.dimensions! > 65536 ||
        typeof input.sendDimensions !== "boolean"
      )
        throw new ApiError(400, "请输入有效的向量维度，并选择是否发送 dimensions");
      if (
        input.provider === "siliconflow" &&
        /^(Pro\/)?BAAI\/bge-m3$/i.test(model) &&
        (input.dimensions !== 1024 || input.sendDimensions)
      )
        throw new ApiError(400, "硅基流动 BGE-M3 必须使用1024维，且不发送 dimensions");
      binding.dimensions = input.dimensions;
      binding.sendDimensions = input.sendDimensions;
    }
    return binding;
  }
  async save(userId: number, rawRole: string, input: SaveModelSetting): Promise<ModelSettingView> {
    const role = this.role(rawRole);
    const binding = this.validateBinding(role, input);
    const { baseUrl } = binding;
    await this.store.transaction(async (tx) => {
      // Serialize saves for the account, including the first insert of a role.
      await tx.lock("users", userId);
      const rows = await tx.list("modelSettings", { userId });
      const currentRow =
        rows.find((row) => row.role === role) ||
        (role === "agent" ? rows.find((row) => row.role === "chat") : undefined);
      const current = currentRow?.binding as ModelBinding | undefined;
      const fallback = environmentBindings(this.config)[role];
      let apiKey = input.apiKey?.trim();
      if (!apiKey && normalizedModelUrl(current?.baseUrl || fallback.baseUrl) === baseUrl) {
        if (currentRow)
          apiKey = decryptModelSecret(
            this.config,
            currentRow.encryptedApiKey,
            `${userId}/${currentRow.role}`,
          );
        else {
          const global = await tx.list("systemModelSettings");
          if (!global.some((row) => row.role === role || (role === "agent" && row.role === "chat")))
            apiKey = fallback.apiKey;
        }
      }
      if (!apiKey) throw new ApiError(400, "首次配置或修改 API 地址时，请填写对应的 API Key");
      const previous = rows.find((row) => row.role === role);
      await tx.save("modelSettings", {
        id: previous?.id,
        userId,
        role,
        binding,
        encryptedApiKey: encryptModelSecret(this.config, apiKey, `${userId}/${role}`),
      });
    });
    return (await this.list(userId)).find((x) => x.role === role)!;
  }
  async reset(userId: number, rawRole: string) {
    const role = this.role(rawRole);
    await this.store.transaction(async (tx) => {
      await tx.lock("users", userId);
      for (const row of await tx.list("modelSettings", { userId, role }))
        await tx.delete("modelSettings", row.id);
    });
    return (await this.list(userId)).find((x) => x.role === role)!;
  }

  private async assertAdmin(userId: number, store = this.store) {
    const user = await store.get("users", userId);
    if (user?.isAdmin !== true && user?.isAdmin !== 1)
      throw new ApiError(403, "仅管理员可管理全站默认模型");
  }
  async listSystem(userId: number): Promise<SystemModelSettingView[]> {
    await this.assertAdmin(userId);
    const defaults = environmentBindings(this.config);
    const rows = await this.store.list("systemModelSettings");
    return MODEL_ROLES.map((role) => {
      const explicit = rows.find((row) => row.role === role);
      const chat = role === "agent" ? rows.find((row) => row.role === "chat") : undefined;
      const row = explicit || chat;
      const binding = row ? this.fromRow(row, `global/${row.role}`, false) : defaults[role];
      return {
        ...this.view(role, binding, explicit ? "global" : chat ? "chat" : "system"),
        fallbackModel: (chat?.binding as ModelBinding | undefined)?.model || defaults[role].model,
        hasOverride: !!explicit,
      };
    });
  }
  private async systemCandidate(role: ModelRole, input: SaveModelSetting, store = this.store) {
    const binding = this.validateBinding(role, input);
    assertSystemModelUrl(binding.baseUrl);
    const rows = await store.list("systemModelSettings");
    const previous = rows.find((row) => row.role === role);
    const inherited =
      previous || (role === "agent" ? rows.find((row) => row.role === "chat") : undefined);
    const fallback = environmentBindings(this.config)[role];
    const current = (inherited?.binding as ModelBinding | undefined) || fallback;
    let apiKey = input.apiKey?.trim();
    if (!apiKey && normalizedModelUrl(current.baseUrl) === binding.baseUrl)
      apiKey = inherited
        ? decryptModelSecret(this.config, inherited.encryptedApiKey, `global/${inherited.role}`)
        : fallback.apiKey;
    if (!apiKey) throw new ApiError(400, "首次配置或修改 API 地址时，请填写对应的 API Key");
    return { binding, apiKey, previous, current };
  }
  private confirmEmbedding(
    role: ModelRole,
    current: ModelBinding,
    next: ModelBinding,
    confirmed: boolean | undefined,
  ) {
    if (
      role === "embedding" &&
      confirmed !== true &&
      modelIdentity(current) !== modelIdentity(next)
    )
      throw new ApiError(409, "更换向量配置可能需要重建知识库索引，请确认后继续");
  }
  async testSystem(userId: number, rawRole: string, input: SaveModelSetting) {
    await this.assertAdmin(userId);
    const role = this.role(rawRole);
    const { binding, apiKey } = await this.systemCandidate(role, input);
    await probeModel(role, { ...binding, apiKey });
    return { success: true };
  }
  async saveSystem(userId: number, rawRole: string, input: SaveModelSetting) {
    await this.assertAdmin(userId);
    const role = this.role(rawRole);
    const candidate = await this.systemCandidate(role, input);
    this.confirmEmbedding(role, candidate.current, candidate.binding, input.confirmEmbeddingChange);
    // Keep outbound calls outside the write lock. Recheck permissions and the tested key at commit.
    await probeModel(role, { ...candidate.binding, apiKey: candidate.apiKey });
    await this.store.withSystemModelSettingsLock(async (store) => {
      await this.assertAdmin(userId, store);
      const { binding, apiKey, previous, current } = await this.systemCandidate(role, input, store);
      this.confirmEmbedding(role, current, binding, input.confirmEmbeddingChange);
      if (
        apiKey !== candidate.apiKey ||
        previous?.encryptedApiKey !== candidate.previous?.encryptedApiKey
      )
        throw new ApiError(409, "模型配置已被修改，请刷新后重试");
      await store.save("systemModelSettings", {
        id: previous?.id,
        role,
        binding,
        encryptedApiKey: encryptModelSecret(this.config, apiKey, `global/${role}`),
      });
    });
    return (await this.listSystem(userId)).find((item) => item.role === role)!;
  }
  async resetSystem(userId: number, rawRole: string, confirmEmbeddingChange: boolean) {
    await this.assertAdmin(userId);
    const role = this.role(rawRole);
    await this.store.withSystemModelSettingsLock(async (store) => {
      await this.assertAdmin(userId, store);
      const [row] = await store.list("systemModelSettings", { role });
      if (!row) return;
      this.confirmEmbedding(
        role,
        row.binding,
        environmentBindings(this.config)[role],
        confirmEmbeddingChange,
      );
      await store.delete("systemModelSettings", row.id);
    });
    return (await this.listSystem(userId)).find((item) => item.role === role)!;
  }
}
