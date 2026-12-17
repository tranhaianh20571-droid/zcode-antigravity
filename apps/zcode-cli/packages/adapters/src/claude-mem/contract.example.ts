import { ClaudeMemRuntimeClient } from "./client.js";

export function createClaudeMemAdapterExample(options: { readonly zcodeHome: string }) {
  const client = new ClaudeMemRuntimeClient({ zcodeHome: options.zcodeHome });
  return { client, resolveSettings: () => client.resolveSettings() };
}
