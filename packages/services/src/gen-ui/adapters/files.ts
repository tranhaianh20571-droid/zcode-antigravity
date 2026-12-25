import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import {
  GEN_UI_HTML_MAX_BYTES,
  genUiStateTargetSchema,
  type GenUiDocument,
  type GenUiStateTarget,
} from "@zcode/shared/gen-ui";
import { getGenUiOutputDirectory } from "@zcode/shared/node";

const GEN_UI_FILE_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*\.html$/u;
const GEN_UI_HASH_SEGMENT_PATTERN = /^[0-9a-f]{64}$/u;

export function assertGenUiFragment(html: string): void {
  if (Buffer.byteLength(html, "utf8") > GEN_UI_HTML_MAX_BYTES)
    throw new Error("Gen UI file exceeds 5 MB");
  if (/<(?:!doctype\b|\/?(?:html|head|body)(?:\s|>))/iu.test(html))
    throw new Error("Gen UI requires an HTML fragment");
}

function isInsideRoot(root: string, candidate: string): boolean {
  const child = relative(root, candidate);
  return Boolean(child) && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

/**
 * 修复原因：历史消息可能把 Windows 路径拼错（如漏点）或写入相对文件名；这些坏路径
 * 在 CLI 规范化之前已经落盘。这里不放宽 outputRoot 边界，只按已校验的合法 basename
 * 在当前会话目录与合法 <hash64>/<basename> 中查找候选，命中后仍走完整的防符号链接和
 * 片段校验，并回传规范绝对路径供前端后续保存/Tweak 对齐。
 */
async function readValidatedGenUiDocument(
  root: string,
  candidate: string,
): Promise<GenUiDocument> {
  const canonicalRoot = await realpath(root);
  const relativeCandidate = relative(root, candidate);
  let current = canonicalRoot;
  for (const segment of relativeCandidate.split(sep)) {
    if (!segment) continue;
    current = join(current, segment);
    if ((await lstat(current)).isSymbolicLink())
      throw new Error("Gen UI does not read symbolic links");
  }
  const before = await lstat(current);
  const canonicalFile = await realpath(current);
  const canonicalChild = relative(canonicalRoot, canonicalFile);
  if (
    !canonicalChild ||
    canonicalChild === ".." ||
    canonicalChild.startsWith(`..${sep}`) ||
    isAbsolute(canonicalChild)
  )
    throw new Error("Gen UI file escaped the output directory");
  if (!before.isFile() || before.size > GEN_UI_HTML_MAX_BYTES)
    throw new Error("Gen UI requires a regular file under 5 MB");
  const handle = await open(current, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino)
      throw new Error("Gen UI file changed while opening");
    const bytes = Buffer.alloc(GEN_UI_HTML_MAX_BYTES + 1);
    let used = 0;
    while (used < bytes.length) {
      const result = await handle.read(bytes, used, bytes.length - used, used);
      if (!result.bytesRead) break;
      used += result.bytesRead;
    }
    if (used > GEN_UI_HTML_MAX_BYTES) throw new Error("Gen UI file exceeds 5 MB");
    const html = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, used));
    assertGenUiFragment(html);
    return { path: normalize(candidate), html };
  } finally {
    await handle.close();
  }
}

export async function readGenUiDocument(
  raw: GenUiStateTarget,
  outputRoot: string,
): Promise<GenUiDocument> {
  const input = genUiStateTargetSchema.parse(raw);
  if (!isAbsolute(outputRoot) || !isAbsolute(input.path) || !isAbsolute(input.workspacePath))
    throw new Error("Invalid executor path");
  const root = resolve(outputRoot);
  const file = normalize(input.path);
  if (isInsideRoot(root, file)) return readValidatedGenUiDocument(root, file);

  // 路径不在 outputRoot 内：保持根目录安全边界，只查询校验过的合法文件名候选。
  const segments = input.path.split(/[\\/]/u);
  const name = segments.at(-1) ?? "";
  if (!GEN_UI_FILE_NAME_PATTERN.test(name))
    throw new Error("Gen UI file is outside the host output directory");
  const candidates: string[] = [];
  const scope = {
    workspacePath: input.workspacePath,
    ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
    sessionId: input.sessionId,
  };
  const sessionCandidate = resolve(getGenUiOutputDirectory(root, scope), name);
  if (isInsideRoot(root, sessionCandidate)) candidates.push(sessionCandidate);
  const hashSegment = segments.at(-2);
  if (segments.length >= 2 && hashSegment && GEN_UI_HASH_SEGMENT_PATTERN.test(hashSegment)) {
    const forkedCandidate = resolve(root, hashSegment, name);
    if (isInsideRoot(root, forkedCandidate) && !candidates.includes(forkedCandidate))
      candidates.push(forkedCandidate);
  }
  for (const candidate of candidates) {
    if (!(await pathExists(candidate))) continue;
    return readValidatedGenUiDocument(root, candidate);
  }
  throw new Error("Gen UI file is outside the host output directory");
}
