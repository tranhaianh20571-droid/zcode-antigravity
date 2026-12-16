import {
  classifyHookCompatibility,
  type HookCompatibilityAssessment,
  type HookCompatibilityInput,
  type HookCompatibilityLevel,
} from "@zcode/shared";

export type HookCompatibilitySource = HookCompatibilityInput;

export const HOOK_COMPATIBILITY_LABEL_IDS: Record<HookCompatibilityLevel, string> = {
  compatible: "settings.hooks.compatibility.compatible",
  partial: "settings.hooks.compatibility.partial",
  "native-only": "settings.hooks.compatibility.nativeOnly",
};

export interface HookCompatibilityBadgeModel {
  level: HookCompatibilityLevel;
  labelId: string;
  reasons: string[];
}

export function assessHookCompatibility(
  hook: HookCompatibilitySource,
): HookCompatibilityAssessment {
  return classifyHookCompatibility({
    args: hook.args,
    command: hook.command,
    custom: hook.custom,
    event: hook.event,
    matcher: hook.matcher,
    type: hook.type,
  });
}

export function getHookCompatibilityBadge(
  hook: HookCompatibilitySource,
): HookCompatibilityBadgeModel {
  const assessment = assessHookCompatibility(hook);
  return {
    labelId: HOOK_COMPATIBILITY_LABEL_IDS[assessment.level],
    level: assessment.level,
    reasons: assessment.reasons,
  };
}
