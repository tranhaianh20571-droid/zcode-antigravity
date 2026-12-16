import type {
  BrowserBackendDescriptor,
  BrowserCommand,
  BrowserCommandResult,
  BrowserControlPort,
} from "@zcode/contracts";
import {
  MAX_BROWSER_IMAGE_INLINE_BYTES,
  readTrimmedString,
  requireString,
  utf8ByteLength,
  type ToolCallResult,
  type ToolDefinition,
  type ZcodeHostRuntimeContext,
} from "./zcode-host-mcp-shared.js";

export function buildZcodeHostBrowserTools(
  context: ZcodeHostRuntimeContext,
  port: BrowserControlPort,
): ToolDefinition[] {
  const executeBrowserCommand = async (
    args: Record<string, unknown>,
    command: BrowserCommand,
  ): Promise<ToolCallResult> => {
    const backend = await resolveBrowserBackend(port, context.sessionId, args);
    const result = await port.execute({
      browserGeneration: backend.generation,
      browserId: backend.id,
      command,
      sessionId: context.sessionId,
    });
    return { payload: compactBrowserResult(result) };
  };
  const readOnly = { readOnlyHint: true };
  const mutating = { readOnlyHint: false };
  return [
    {
      annotations: readOnly,
      description: "List ZCode embedded browser backends available to this session.",
      execute: async () => {
        const browsers = await port.list({ sessionId: context.sessionId });
        return { payload: { browsers: browsers.map(compactBrowserDescriptor) } };
      },
      inputSchema: { additionalProperties: false, properties: {}, type: "object" },
      name: "zcode_browser_list",
    },
    {
      annotations: readOnly,
      description: "Read the current page state (url, title, navigation flags) from the embedded browser.",
      execute: async (args) =>
        await executeBrowserCommand(args, {
          method: "getState",
          ...optionalTabId(args),
        }),
      inputSchema: {
        additionalProperties: false,
        properties: {
          browserGeneration: { type: "number" },
          browserId: { type: "string" },
          tabId: { type: "string" },
        },
        type: "object",
      },
      name: "zcode_browser_get_state",
    },
    {
      annotations: readOnly,
      description: "Read a bounded accessibility/DOM snapshot of the current embedded browser page.",
      execute: async (args) =>
        await executeBrowserCommand(args, {
          method: "snapshot",
          ...(typeof args.maxElements === "number" ? { maxElements: args.maxElements } : {}),
          ...(typeof args.includeHidden === "boolean"
            ? { includeHidden: args.includeHidden }
            : {}),
          ...optionalTabId(args),
        }),
      inputSchema: {
        additionalProperties: false,
        properties: {
          browserGeneration: { type: "number" },
          browserId: { type: "string" },
          includeHidden: { type: "boolean" },
          maxElements: { type: "integer", minimum: 1 },
          tabId: { type: "string" },
        },
        type: "object",
      },
      name: "zcode_browser_snapshot",
    },
    {
      annotations: readOnly,
      description: "List controlled tabs in the current embedded browser session.",
      execute: async (args) => await executeBrowserCommand(args, { method: "list" }),
      inputSchema: {
        additionalProperties: false,
        properties: {
          browserGeneration: { type: "number" },
          browserId: { type: "string" },
        },
        type: "object",
      },
      name: "zcode_browser_tabs",
    },
    {
      annotations: readOnly,
      description: "Capture a screenshot from the embedded browser (large images are summarized).",
      execute: async (args) =>
        await executeBrowserCommand(args, {
          method: "screenshot",
          ...(typeof args.ref === "string" ? { ref: args.ref } : {}),
          ...(typeof args.fullPage === "boolean" ? { fullPage: args.fullPage } : {}),
          ...optionalTabId(args),
        }),
      inputSchema: {
        additionalProperties: false,
        properties: {
          browserGeneration: { type: "number" },
          browserId: { type: "string" },
          fullPage: { type: "boolean" },
          ref: { type: "string" },
          tabId: { type: "string" },
        },
        type: "object",
      },
      name: "zcode_browser_screenshot",
    },
    {
      annotations: mutating,
      description: "Navigate the embedded browser to a URL.",
      execute: async (args) => {
        const url = requireString(args.url, "url");
        return await executeBrowserCommand(args, {
          method: "navigate",
          url,
          ...optionalTabId(args),
        });
      },
      inputSchema: {
        additionalProperties: false,
        properties: {
          browserGeneration: { type: "number" },
          browserId: { type: "string" },
          tabId: { type: "string" },
          url: { type: "string" },
        },
        required: ["url"],
        type: "object",
      },
      name: "zcode_browser_navigate",
    },
    {
      annotations: mutating,
      description: "Click an element in the embedded browser by ref or coordinates.",
      execute: async (args) =>
        await executeBrowserCommand(args, {
          method: "click",
          ...(typeof args.ref === "string" ? { ref: args.ref } : {}),
          ...(typeof args.x === "number" ? { x: args.x } : {}),
          ...(typeof args.y === "number" ? { y: args.y } : {}),
          ...(args.button === "left" || args.button === "right" || args.button === "middle"
            ? { button: args.button }
            : {}),
          ...(typeof args.doubleClick === "boolean" ? { doubleClick: args.doubleClick } : {}),
          ...optionalModifiers(args),
          ...optionalTabId(args),
        }),
      inputSchema: {
        additionalProperties: false,
        properties: {
          browserGeneration: { type: "number" },
          browserId: { type: "string" },
          button: { enum: ["left", "right", "middle"], type: "string" },
          doubleClick: { type: "boolean" },
          modifiers: { items: { type: "string" }, type: "array" },
          ref: { type: "string" },
          tabId: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
        },
        type: "object",
      },
      name: "zcode_browser_click",
    },
    {
      annotations: mutating,
      description: "Fill a form field in the embedded browser by element ref.",
      execute: async (args) =>
        await executeBrowserCommand(args, {
          method: "fill",
          ref: requireString(args.ref, "ref"),
          value: requireString(args.value, "value", true),
          ...optionalTabId(args),
        }),
      inputSchema: {
        additionalProperties: false,
        properties: {
          browserGeneration: { type: "number" },
          browserId: { type: "string" },
          ref: { type: "string" },
          tabId: { type: "string" },
          value: { type: "string" },
        },
        required: ["ref", "value"],
        type: "object",
      },
      name: "zcode_browser_fill",
    },
    {
      annotations: mutating,
      description: "Type text into the focused element or a ref in the embedded browser.",
      execute: async (args) =>
        await executeBrowserCommand(args, {
          method: "type",
          text: requireString(args.text, "text", true),
          ...(typeof args.ref === "string" ? { ref: args.ref } : {}),
          ...optionalTabId(args),
        }),
      inputSchema: {
        additionalProperties: false,
        properties: {
          browserGeneration: { type: "number" },
          browserId: { type: "string" },
          ref: { type: "string" },
          tabId: { type: "string" },
          text: { type: "string" },
        },
        required: ["text"],
        type: "object",
      },
      name: "zcode_browser_type",
    },
    {
      annotations: mutating,
      description: "Press a keyboard key in the embedded browser.",
      execute: async (args) =>
        await executeBrowserCommand(args, {
          method: "press",
          key: requireString(args.key, "key"),
          ...(typeof args.ref === "string" ? { ref: args.ref } : {}),
          ...optionalModifiers(args),
          ...optionalTabId(args),
        }),
      inputSchema: {
        additionalProperties: false,
        properties: {
          browserGeneration: { type: "number" },
          browserId: { type: "string" },
          key: { type: "string" },
          modifiers: { items: { type: "string" }, type: "array" },
          ref: { type: "string" },
          tabId: { type: "string" },
        },
        required: ["key"],
        type: "object",
      },
      name: "zcode_browser_press",
    },
    {
      annotations: mutating,
      description: "Scroll the embedded browser page or an element.",
      execute: async (args) =>
        await executeBrowserCommand(args, {
          method: "scroll",
          ...(typeof args.ref === "string" ? { ref: args.ref } : {}),
          ...(typeof args.x === "number" ? { x: args.x } : {}),
          ...(typeof args.y === "number" ? { y: args.y } : {}),
          ...optionalTabId(args),
        }),
      inputSchema: {
        additionalProperties: false,
        properties: {
          browserGeneration: { type: "number" },
          browserId: { type: "string" },
          ref: { type: "string" },
          tabId: { type: "string" },
          x: { type: "number" },
          y: { type: "number" },
        },
        type: "object",
      },
      name: "zcode_browser_scroll",
    },
    {
      annotations: mutating,
      description: "Evaluate JavaScript in the embedded browser page.",
      execute: async (args) =>
        await executeBrowserCommand(args, {
          method: "evaluate",
          expression: requireString(args.expression, "expression"),
          ...optionalTabId(args),
        }),
      inputSchema: {
        additionalProperties: false,
        properties: {
          browserGeneration: { type: "number" },
          browserId: { type: "string" },
          expression: { type: "string" },
          tabId: { type: "string" },
        },
        required: ["expression"],
        type: "object",
      },
      name: "zcode_browser_evaluate",
    },
  ];
}

async function resolveBrowserBackend(
  port: BrowserControlPort,
  sessionId: string,
  args: Record<string, unknown>,
): Promise<BrowserBackendDescriptor> {
  const requestedId = readTrimmedString(args.browserId);
  const requestedGeneration =
    typeof args.browserGeneration === "number" && Number.isFinite(args.browserGeneration)
      ? args.browserGeneration
      : undefined;
  if (requestedId && requestedGeneration !== undefined) {
    return {
      capabilities: {},
      generation: requestedGeneration,
      id: requestedId,
      name: requestedId,
      type: "iab",
    };
  }
  const browsers = await port.list({ sessionId });
  if (requestedId) {
    const exact = browsers.find((browser) => browser.id === requestedId);
    if (exact) return exact;
    throw new Error(`ZCode browser backend not found: ${requestedId}`);
  }
  const selected = browsers.find((browser) => browser.type === "iab") ?? browsers[0];
  if (!selected) {
    throw new Error("No ZCode embedded browser backend is available for this session");
  }
  return selected;
}

function compactBrowserDescriptor(descriptor: BrowserBackendDescriptor): Record<string, unknown> {
  return {
    capabilities: {
      ...(descriptor.capabilities.browser
        ? { browser: descriptor.capabilities.browser.map((item) => item.id) }
        : {}),
      ...(descriptor.capabilities.tab
        ? { tab: descriptor.capabilities.tab.map((item) => item.id) }
        : {}),
    },
    generation: descriptor.generation,
    id: descriptor.id,
    ...(descriptor.metadata ? { metadata: descriptor.metadata } : {}),
    name: descriptor.name,
    type: descriptor.type,
  };
}

function compactBrowserResult(result: BrowserCommandResult): unknown {
  if (!result.image) return result;
  const imageBytes = utf8ByteLength(result.image.base64);
  if (imageBytes <= MAX_BROWSER_IMAGE_INLINE_BYTES) return result;
  const { image: _image, ...rest } = result;
  return {
    ...rest,
    hasMore: false,
    image: {
      bytes: imageBytes,
      mimeType: result.image.mimeType,
      omitted: true,
    },
    nextOffset: null,
    truncated: true,
  };
}

function optionalTabId(args: Record<string, unknown>): { tabId?: string } {
  const tabId = readTrimmedString(args.tabId);
  return tabId ? { tabId } : {};
}

function optionalModifiers(
  args: Record<string, unknown>,
): { modifiers?: Array<"Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift"> } {
  if (!Array.isArray(args.modifiers)) return {};
  const allowed = new Set(["Alt", "Control", "ControlOrMeta", "Meta", "Shift"]);
  const modifiers = args.modifiers.filter(
    (value): value is "Alt" | "Control" | "ControlOrMeta" | "Meta" | "Shift" =>
      typeof value === "string" && allowed.has(value),
  );
  return modifiers.length > 0 ? { modifiers } : {};
}
