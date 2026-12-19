// Ticket 05 Pass 5A-2：从进程 Provider Registry 解析 Decider 所用 Provider 的凭据/端点。
// 凭据复用既有 Provider 配置，不新增独立 API key 字段；动态账号/无静态 key 的 Provider 保守返回 undefined。
import type { EntryDeciderProviderResolver } from "@zcode/adapters";
import type { ProviderRegistryModelSource } from "../../app/provider-registry-model-runtime.js";

export function createEntryDeciderProviderResolver(
  registry: ProviderRegistryModelSource | undefined,
): EntryDeciderProviderResolver {
  return (providerId: string) => {
    const provider = registry?.getProvider(providerId);
    if (!provider) return undefined;
    const baseUrl = provider.config.api?.baseUrl?.trim();
    if (!baseUrl) return undefined;
    const access = provider.config.access;
    const apiKey =
      access?.type === "api-key" || access?.type === "zhipu-coding-plan-api-key"
        ? access.apiKey?.trim() || undefined
        : undefined;
    if (!apiKey) return undefined;
    const headers = provider.config.api?.headers;
    return {
      baseUrl,
      apiKey,
      ...(headers ? { headers: { ...headers } } : {}),
    };
  };
}
