const SEMVER_PATTERN = /^(?:v|agy_acp_server_)?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/iu;
export const ANTIGRAVITY_PROMPT_STEERING_MIN_VERSION = "1.5.0";

interface Semver {
  major: number;
  minor: number;
  patch: number;
}

function parseVersion(version: string | undefined): Semver | undefined {
  const match = SEMVER_PATTERN.exec(version?.trim() ?? "");
  if (!match) return undefined;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
  };
}

function compareVersions(left: Semver, right: Semver): number {
  return left.major - right.major || left.minor - right.minor || left.patch - right.patch;
}

export interface AntigravityPromptSteeringCapabilitiesLike {
  readonly supportsPromptSteering?: boolean;
}

/**
 * Prompt Steering 版本门：agy >= 1.5.0 才支持用新的 session/prompt 在运行中插话；
 * 更老版本必须退回排队，不能以 session/cancel 打断当前轮（会误杀后台子代理）。
 */
export function supportsAntigravityPromptSteering(
  source: string | AntigravityPromptSteeringCapabilitiesLike | undefined,
): boolean {
  if (typeof source === "string") {
    const parsed = parseVersion(source);
    if (!parsed) return false;
    const minimum = parseVersion(ANTIGRAVITY_PROMPT_STEERING_MIN_VERSION)!;
    return compareVersions(parsed, minimum) >= 0;
  }
  return source?.supportsPromptSteering === true;
}

export type AntigravityPromptSteeringPhase = "pre_steer" | "post_steer";

export interface AntigravityPromptSteerBoundaryDecision {
  accepted: boolean;
  boundary: boolean;
  segment: number;
  phase: AntigravityPromptSteeringPhase;
}

/**
 * 运行中插话转向边界状态机：
 * - 受理新的 steer prompt 时推进 segment 并要求调用方关闭旧回复的活动 text/reasoning 段，
 *   使转向前的回复尾部与转向后的新回复在规范时间线中成为独立的 part/segment。
 * - 后续 session/update 归属 post_steer 阶段，直到本轮收口。
 */
export class AntigravityPromptSteeringStateMachine {
  readonly supported: boolean;
  #phase: AntigravityPromptSteeringPhase = "pre_steer";
  #segment = 0;
  #pendingSteers = 0;
  #hasSteered = false;

  constructor(options: { supported: boolean }) {
    this.supported = options.supported;
  }

  get phase(): AntigravityPromptSteeringPhase {
    return this.#phase;
  }

  get segment(): number {
    return this.#segment;
  }

  get pendingSteers(): number {
    return this.#pendingSteers;
  }

  get hasSteered(): boolean {
    return this.#hasSteered;
  }

  requestSteer(): AntigravityPromptSteerBoundaryDecision {
    if (!this.supported) {
      return { accepted: false, boundary: false, phase: this.#phase, segment: this.#segment };
    }
    const boundary =
      this.#segment === 0 || this.#phase === "post_steer" || this.#pendingSteers === 0;
    this.#segment += 1;
    this.#pendingSteers += 1;
    this.#phase = "post_steer";
    this.#hasSteered = true;
    return {
      accepted: true,
      boundary,
      phase: this.#phase,
      segment: this.#segment,
    };
  }

  settleSteer(): void {
    if (this.#pendingSteers > 0) this.#pendingSteers -= 1;
  }

  classifyIncomingUpdate(): AntigravityPromptSteeringPhase {
    return this.#phase;
  }

  finish(): void {
    this.#pendingSteers = 0;
  }
}

export function delayWithAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (timer) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export async function waitForPromisesOrAbort(
  pending: ReadonlySet<Promise<unknown>>,
  abortPromise: Promise<"abort">,
): Promise<void> {
  while (pending.size > 0) {
    const settled = await Promise.race([
      Promise.allSettled(pending).then(() => "settled" as const),
      abortPromise,
    ]);
    if (settled === "abort") return;
    await Promise.resolve();
  }
}
