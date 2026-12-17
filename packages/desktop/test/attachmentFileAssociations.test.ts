import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

import {
  ATTACHMENT_FILE_ASSOCIATION_GROUPS,
  WINDOWS_HKLM_RESTORE_CANDIDATES,
  buildAttachmentFileAssociations,
  buildLegacyDirtyFileAssociationNames,
  buildWindowsAttachmentProgId,
  renderWindowsAttachmentFileAssociationsNsh,
} from "../scripts/attachment-file-associations.mjs";

const desktopDir = resolve(import.meta.dirname, "..");

describe("attachment file associations", () => {
  it("electron-builder 只在 mac 和 linux 配置 fileAssociations，禁止顶层或 win 走上游 FileAssociation.nsh", async () => {
    const configModule = await import("../electron-builder.config.js");
    const config = configModule.default;

    expect(config.fileAssociations).toBeUndefined();
    expect(config.win?.fileAssociations).toBeUndefined();

    const expected = buildAttachmentFileAssociations(config.productName);
    expect(config.mac?.fileAssociations).toEqual(expected);
    expect(config.linux?.fileAssociations).toEqual(expected);
    expect(
      expected.every(
        (entry) => entry.role === "Viewer" && entry.rank === "Alternate",
      ),
    ).toBe(true);
  });

  it("build/attachment-file-associations.nsh 与单一事实源生成器逐字节同步", () => {
    const committed = readFileSync(
      resolve(desktopDir, "build/attachment-file-associations.nsh"),
      "utf8",
    ).replaceAll("\r\n", "\n");
    const rendered = renderWindowsAttachmentFileAssociationsNsh();
    expect(committed).toBe(rendered);
  });

  it("生成的 Windows NSIS 关联宏只登记 OpenWithProgids，绝不将 Zeno/ZCode 写入后缀默认值", () => {
    const nsh = renderWindowsAttachmentFileAssociationsNsh();
    const allExtensions = ATTACHMENT_FILE_ASSOCIATION_GROUPS.flatMap(
      (group) => group.extensions,
    );

    expect(allExtensions).toHaveLength(29);
    expect(buildWindowsAttachmentProgId("dev.zeno.app", "Office")).toBe(
      "dev.zeno.app.Office",
    );
    expect(buildLegacyDirtyFileAssociationNames("Office")).toEqual([
      "ZCode Office",
      "ZCode Preview Office",
      "Zeno Office",
      "Zeno Preview Office",
    ]);

    // 确认不会出现将自家 ProgID 写成 .<ext> 默认值的指令。
    expect(nsh).not.toMatch(
      /WriteRegStr\s+SHELL_CONTEXT\s+"[^"]*\\\.\$\{EXT\}"\s+""\s+"\$\{APP_ID\}/,
    );
    expect(nsh).not.toMatch(
      /WriteRegStr\s+SHELL_CONTEXT\s+"[^"]*\\\.\$\{EXT\}"\s+""\s+"\$\{PRODUCT_NAME\}/,
    );
    // 确认命令行同时对 $appExe 和 %1 加引号，兼容带空格的安装目录和文件路径。
    expect(nsh).toContain('`"$appExe" "%1"`');
    expect(nsh).toContain('"FriendlyAppName" "${PRODUCT_NAME}"');

    for (const group of ATTACHMENT_FILE_ASSOCIATION_GROUPS) {
      expect(nsh).toContain(
        `!insertmacro ZCodeRegisterAttachmentProgId "${group.name}"`,
      );
      expect(nsh).toContain(
        `!insertmacro ZCodeUnregisterAttachmentProgId "${group.name}"`,
      );
      for (const ext of group.extensions) {
        expect(nsh).toContain(
          `!insertmacro ZCodeRegisterAttachmentExtension "${ext}" "${group.name}"`,
        );
        expect(nsh).toContain(
          `!insertmacro ZCodeUnregisterAttachmentExtension "${ext}" "${group.name}"`,
        );
        expect(nsh).toContain(
          `!insertmacro ZCodeRepairHkcuDirtyDefault "${ext}" "${group.name}" "1" "inst_${ext}"`,
        );
      }
    }

    // 确认 Office 5 个核心后缀在全用户安装模式下具备标准微软 Office ProgID 恢复候选。
    expect(WINDOWS_HKLM_RESTORE_CANDIDATES.docx[0]).toBe("Word.Document.12");
    expect(WINDOWS_HKLM_RESTORE_CANDIDATES.xlsx[0]).toBe("Excel.Sheet.12");
    expect(WINDOWS_HKLM_RESTORE_CANDIDATES.xls[0]).toBe("Excel.Sheet.8");
    expect(WINDOWS_HKLM_RESTORE_CANDIDATES.xlsm[0]).toBe(
      "Excel.SheetMacroEnabled.12",
    );
    expect(WINDOWS_HKLM_RESTORE_CANDIDATES.pptx[0]).toBe("PowerPoint.Show.12");
  });
});
