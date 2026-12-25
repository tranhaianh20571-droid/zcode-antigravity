import { projectGenUiReferences } from "@/gen-ui/domain/references.js";

export function collectGenUiSourcePaths(text: string): readonly string[] {
  // 这里只识别完整引用以去重，不挂载页面；执行时机和文件授权仍由原有 Gen UI 链路负责。
  return [
    ...new Set(
      projectGenUiReferences(text, true).flatMap((part) =>
        part.kind === "ui" ? [part.reference.path] : [],
      ),
    ),
  ];
}

function normalizeSourcePath(value: string): string {
  const slashed = value.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  // 修复原因：历史 Antigravity 会话的 fileChanges 可能记录了带前导斜杠的 Windows 盘符路径（/C:/Users/...），
  // 剥离前导斜杠并对 Windows 盘符路径做大小写归一，不影响 POSIX 路径大小写敏感语义。
  const withoutLeadingDriveSlash = slashed.replace(/^\/+([A-Za-z]:\/)/, "$1");
  return /^[A-Za-z]:\//.test(withoutLeadingDriveSlash)
    ? withoutLeadingDriveSlash.toLowerCase()
    : withoutLeadingDriveSlash;
}

export function matchesGenUiSourcePath(path: string, sources: readonly string[]): boolean {
  const candidate = normalizeSourcePath(path);
  return sources.some((source) => normalizeSourcePath(source) === candidate);
}
