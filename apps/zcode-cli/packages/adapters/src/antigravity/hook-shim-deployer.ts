import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile } from "@zcode/shared/node";
import { resolveAntigravityProfileManagedDir } from "./profile-isolation.js";

export const ANTIGRAVITY_HOOK_SHIM_FILENAME = "zcode-hook-shim.mjs";

export interface AntigravityHookShimConfig {
  readonly endpointUrl: string;
  readonly bearerToken: string;
  readonly requestTimeoutMs?: number;
}

export function resolveAntigravityHookShimPath(profileDir: string): string {
  return join(resolveAntigravityProfileManagedDir(profileDir), ANTIGRAVITY_HOOK_SHIM_FILENAME);
}

export function buildAntigravityHookShimScript(config: AntigravityHookShimConfig): string {
  const timeoutMs = Math.max(1_000, config.requestTimeoutMs ?? 70_000);
  return `// ZCode Antigravity hook bridge shim (auto-generated; do not edit).
// Forwards the Antigravity hook stdin payload to the local ZCode loopback
// Hook Bridge and always exits 0 with valid Antigravity protojson on stdout.
import http from "node:http";

const ENDPOINT_URL = ${JSON.stringify(config.endpointUrl)};
const BEARER_TOKEN = ${JSON.stringify(config.bearerToken)};
const REQUEST_TIMEOUT_MS = ${timeoutMs};

function fallbackResponse(eventName) {
  if (eventName === "PreToolUse") {
    return { decision: "deny", reason: "ZCode hook bridge request failed" };
  }
  return {};
}

let responseWritten = false;

function writeResponse(eventName, payload) {
  if (responseWritten) return;
  responseWritten = true;
  let response = payload;
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    response = fallbackResponse(eventName);
  }
  process.stdout.write(JSON.stringify(response), () => {
    process.exit(0);
  });
}

const eventName = typeof process.argv[2] === "string" ? process.argv[2] : "";
const chunks = [];
process.stdin.on("data", (chunk) => {
  chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
});
process.stdin.on("error", () => {
  writeResponse(eventName, fallbackResponse(eventName));
});
process.stdin.on("end", () => {
  const body = Buffer.concat(chunks);
  let parsedUrl;
  try {
    parsedUrl = new URL(ENDPOINT_URL);
  } catch {
    writeResponse(eventName, fallbackResponse(eventName));
    return;
  }
  const request = http.request(
    {
      agent: false,
      headers: {
        "content-length": String(body.byteLength),
        "content-type": "application/json",
        connection: "close",
        "x-zcode-hook-event": eventName,
        authorization: "Bearer " + BEARER_TOKEN,
      },
      hostname: parsedUrl.hostname,
      method: "POST",
      path: parsedUrl.pathname + parsedUrl.search,
      port: parsedUrl.port ? Number(parsedUrl.port) : 80,
      timeout: REQUEST_TIMEOUT_MS,
    },
    (response) => {
      const responseChunks = [];
      response.on("data", (chunk) => {
        responseChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      });
      response.on("error", () => {
        writeResponse(eventName, fallbackResponse(eventName));
      });
      response.on("end", () => {
        const status = response.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          writeResponse(eventName, fallbackResponse(eventName));
          return;
        }
        try {
          const parsed = JSON.parse(Buffer.concat(responseChunks).toString("utf8"));
          writeResponse(eventName, parsed);
        } catch {
          writeResponse(eventName, fallbackResponse(eventName));
        }
      });
    },
  );
  request.on("timeout", () => {
    request.destroy();
    writeResponse(eventName, fallbackResponse(eventName));
  });
  request.on("error", () => {
    writeResponse(eventName, fallbackResponse(eventName));
  });
  request.end(body);
});
`;
}

export async function deployAntigravityHookShim(
  profileDir: string,
  config: AntigravityHookShimConfig,
): Promise<{ readonly scriptPath: string; readonly source: string }> {
  const scriptPath = resolveAntigravityHookShimPath(profileDir);
  const source = buildAntigravityHookShimScript(config);
  let existing: string | undefined;
  try {
    existing = await readFile(scriptPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "ENOENT") throw error;
  }
  if (existing !== source) {
    await atomicWritePrivateTextFile(scriptPath, source);
  }
  return { scriptPath, source };
}

export interface AntigravityHookShimCommandInput {
  readonly scriptPath: string;
  readonly eventName: string;
  readonly platform?: NodeJS.Platform;
  readonly execPath?: string;
}

export function buildAntigravityHookShimCommand(
  input: AntigravityHookShimCommandInput,
): string {
  const platform = input.platform ?? process.platform;
  const execPath = input.execPath ?? process.execPath;
  if (platform === "win32") {
    return `"${escapeWindowsShellArg(execPath)}" "${escapeWindowsShellArg(input.scriptPath)}" "${escapeWindowsShellArg(input.eventName)}"`;
  }
  return `${quotePosixShellArg(execPath)} ${quotePosixShellArg(input.scriptPath)} ${quotePosixShellArg(input.eventName)}`;
}

function quotePosixShellArg(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function escapeWindowsShellArg(value: string): string {
  return value.replaceAll('"', "");
}
