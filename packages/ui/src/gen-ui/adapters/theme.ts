import { readPluginUiStyleVariables } from "@/plugin-ui/hostPrimitives.js";
import { GEN_UI_STYLE_CONTEXT_KEY, genUiStyleVariablesSchema } from "@zcode/shared/gen-ui";
import { McpUiHostStylesSchema } from "@modelcontextprotocol/ext-apps";

/** Gen UI 使用正文层级与中性色控件；不覆盖第三方 MCP App 的标准 token 投影。 */
export function readGenUiStyleContext() {
  const variables = readPluginUiStyleVariables();
  const isDark = document.documentElement.classList.contains("dark");
  const root = getComputedStyle(document.documentElement);
  const size = Number.parseFloat(root.getPropertyValue("--ui-font-size")) || 14;
  // 根因：Zai 主题的 --color-brand 是单色黑白，readPluginUiStyleVariables 把它映射到 --color-text-info 后，
  // 会覆盖 visualize.css 中 --content-accent / --viz-series-1，导致暗色模式下默认第一系列柱形/折线全变灰白。
  // 仅为 Gen UI 将 --color-text-info 显式对齐到 visualize.css 校准的亮/暗蓝色强调值（不影响第三方 MCP App）。
  variables["--color-text-info"] = isDark ? "rgb(131, 195, 255)" : "rgb(51, 156, 255)";
  const tokens = [
    "primary",
    "primary-foreground",
    "secondary",
    "foreground-subtlest",
    "card",
    "card-border",
    "input",
    "input-focused",
    "input-border",
    "input-border-hover",
    "input-border-focused",
    "hover",
    "selected",
    "border",
    "border-hover",
  ];
  // 标准 MCP primary 带品牌强调语义；Gen UI 控件独立投影，不能连带改变图表和链接。
  const controls = Object.fromEntries(
    tokens.flatMap((token) => {
      const value = root.getPropertyValue(`--color-${token}`).trim();
      return value ? [[`--gen-ui-${token}`, value]] : [];
    }),
  );
  return {
    // SDK 严格校验标准 variables 的枚举键；专用颜色走既有扩展上下文，避免握手失败。
    [GEN_UI_STYLE_CONTEXT_KEY]: genUiStyleVariablesSchema.parse(controls),
    styles: {
      variables: McpUiHostStylesSchema.shape.variables.unwrap().parse({
        ...variables,
        "--font-text-md-size": `${size}px`,
        "--font-text-sm-size": `${size - 2}px`,
        "--font-heading-xs-size": `${size}px`,
        "--font-heading-sm-size": `${size + 2}px`,
        "--font-heading-md-size": `${size + 4}px`,
      }),
    },
  };
}
