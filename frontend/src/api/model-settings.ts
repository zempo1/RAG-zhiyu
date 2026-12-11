import request from "../utils/request";

export type ModelRole = "chat" | "agent" | "vision" | "queryPlan" | "embedding" | "rerank";
export type ModelProvider =
  | "local"
  | "dashscope"
  | "siliconflow"
  | "openai-compatible"
  | "zhipu";
export interface ModelSetting {
  role: ModelRole;
  provider: ModelProvider;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  canReuseApiKey?: boolean;
  source: "system" | "custom" | "chat" | "global";
  dimensions?: number;
  sendDimensions?: boolean;
}
export interface ModelSettingInput {
  provider: Exclude<ModelProvider, "local">;
  baseUrl: string;
  model: string;
  apiKey?: string;
  dimensions?: number;
  sendDimensions?: boolean;
}
export interface GlobalModelSetting extends ModelSetting {
  fallbackModel: string;
  hasOverride: boolean;
}
export type GlobalModelSettingInput = ModelSettingInput & { confirmEmbeddingChange?: boolean };

export const getModelSettings = () =>
  request.get<any, ModelSetting[]>("/api/model-settings", { silentError: true });
export const saveModelSetting = (role: ModelRole, input: ModelSettingInput) =>
  request.put<any, ModelSetting>("/api/model-settings/" + role, input, { silentError: true });
export const resetModelSetting = (role: ModelRole) =>
  request.delete<any, ModelSetting>("/api/model-settings/" + role, { silentError: true });

const globalSettingsUrl = "/api/admin/model-settings";
export const getGlobalModelSettings = () =>
  request.get<any, GlobalModelSetting[]>(globalSettingsUrl, { silentError: true });
export const saveGlobalModelSetting = (role: ModelRole, input: GlobalModelSettingInput) =>
  request.put<any, GlobalModelSetting>(`${globalSettingsUrl}/${role}`, input, {
    silentError: true,
  });
export const resetGlobalModelSetting = (role: ModelRole, confirmEmbeddingChange: boolean) =>
  request.delete<any, GlobalModelSetting>(`${globalSettingsUrl}/${role}`, {
    silentError: true,
    params: confirmEmbeddingChange ? { confirmEmbeddingChange: true } : undefined,
  });
export const testGlobalModelSetting = (role: ModelRole, input: ModelSettingInput) =>
  request.post<any, { success: true }>(`${globalSettingsUrl}/${role}/test`, input, {
    silentError: true,
  });
