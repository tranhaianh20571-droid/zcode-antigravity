import { createHash } from "node:crypto";
import { normalize, win32 } from "node:path";
import type { NativeFileApplication } from "./contract.js";

/** 公开应用 ID 只包含规范化启动 key 的摘要，不暴露命令或路径。 */
export function applicationId(app: Pick<NativeFileApplication, "key">): string {
  return `file-app:${createHash("sha256").update(normalizeApplicationKey(app.key)).digest("hex")}`;
}

export function normalizeApplicationKey(key: string): string {
  return /^[A-Za-z]:[\\/]|^\\\\/.test(key) ? win32.normalize(key).toLowerCase() : normalize(key);
}

export function applicationIdentity(app: NativeFileApplication): string {
  return app.identity?.trim() || `path:${normalizeApplicationKey(app.key)}`;
}

function installationRank(key: string): number {
  const path = key.replaceAll("\\", "/").toLowerCase();
  if (
    /^\/(?:applications|system\/applications|system\/library\/coreservices)\//.test(path) ||
    /^[a-z]:\/program files(?: \(x86\))?\//.test(path) ||
    /^\/usr\/(?:local\/)?share\/applications\//.test(path)
  )
    return 0;
  if (
    /^\/users\/[^/]+\/applications\//.test(path) ||
    path.includes("/appdata/local/programs/") ||
    path.includes("/.local/share/applications/")
  )
    return 1;
  return 2;
}

function preferApplication(left: NativeFileApplication, right: NativeFileApplication): number {
  return (
    Number(right.isDefault) - Number(left.isDefault) ||
    installationRank(left.key) - installationRank(right.key) ||
    (right.version ?? "").localeCompare(left.version ?? "", "en", { numeric: true }) ||
    normalizeApplicationKey(left.key).localeCompare(normalizeApplicationKey(right.key), "en")
  );
}

export function deduplicateApplications(
  applications: NativeFileApplication[],
): NativeFileApplication[] {
  const unique = new Map<string, NativeFileApplication>();
  for (const app of applications) {
    if (
      !app ||
      typeof app.key !== "string" ||
      !app.key ||
      typeof app.name !== "string" ||
      !app.name.trim()
    )
      continue;
    const identity = applicationIdentity(app);
    const previous = unique.get(identity);
    // 同一个 bundle 可能由多个浏览器内核目录注册；按路径去重会显示两条相同 Chromium。
    // 每次枚举使用同一选择顺序，确保菜单 id 对应打开时再次选中的真实实例。
    if (!previous || preferApplication(app, previous) < 0) unique.set(identity, app);
  }
  const names = new Map<string, number>();
  for (const app of unique.values()) {
    const name = app.name.trim().toLocaleLowerCase();
    names.set(name, (names.get(name) ?? 0) + 1);
  }
  return [...unique.values()]
    .map((app) =>
      (names.get(app.name.trim().toLocaleLowerCase()) ?? 0) > 1
        ? { ...app, name: `${app.name} (${applicationIdentity(app).replace(/^[^:]+:/, "")})` }
        : app,
    )
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
}
