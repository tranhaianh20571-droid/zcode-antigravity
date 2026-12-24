export function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${escaped}$`);
}

export function domainRuleSubject(url: string): string | undefined {
  try {
    const parsed = new URL(url.trim());
    const hostname = parsed.hostname.toLowerCase().replace(/\.$/, "");
    return hostname.length > 0 ? `domain:${hostname}` : undefined;
  } catch {
    return undefined;
  }
}

export function webFetchRuleSubjects(url: string): string[] {
  const domain = domainRuleSubject(url);
  return domain ? [domain] : [];
}

export function matchesPermissionRuleToolName(
  ruleToolName: string,
  contextToolName: string,
): boolean {
  if (ruleToolName === contextToolName) return true;
  return contextToolName === "Write" && ruleToolName === "Edit";
}

export function permissionRuleSubjects(input: unknown, toolName: string): string[] {
  if (typeof input === "string") return [input];
  if (!input || typeof input !== "object") return [];
  const record = input as Record<string, unknown>;
  if (toolName === "WebFetch" && typeof record.url === "string") {
    return webFetchRuleSubjects(record.url);
  }
  for (const key of ["command", "url", "file_path", "path", "pattern", "patch_text"]) {
    const value = record[key];
    if (typeof value === "string") return [value];
  }
  return [];
}

export function matchesPermissionRuleContent(subject: string, ruleContent: string): boolean {
  if (ruleContent.endsWith(":*")) {
    const prefix = ruleContent.slice(0, -2);
    return (
      subject === prefix || subject.startsWith(`${prefix} `) || subject.startsWith(`${prefix}\t`)
    );
  }
  if (ruleContent.includes("*")) {
    return wildcardToRegExp(ruleContent).test(subject);
  }
  return subject === ruleContent;
}
