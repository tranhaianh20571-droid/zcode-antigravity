import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// 「用 Zeno 打开」向系统登记的附件类型，macOS/Linux 打包配置、Windows NSIS 脚本和主进程共用这一份。
// 范围按输入框能识别、能预览的附件类型定（docs/desktop/open-file-with-zcode.md），
// 不登记代码文件等任意扩展名，避免挤进每种文件的「打开方式」列表。
export const ATTACHMENT_FILE_ASSOCIATION_GROUPS = [
  { name: "PDF", extensions: ["pdf"] },
  { name: "Image", extensions: ["png", "jpg", "jpeg", "gif", "webp", "svg"] },
  // mkv、avi 不登记：内置视频预览放不出来（实测显示「附件已无法预览」），登记了用户打开后看不了。
  { name: "Video", extensions: ["mp4", "m4v", "mov", "webm"] },
  { name: "Text", extensions: ["txt", "md", "json", "csv", "log"] },
  { name: "Office", extensions: ["docx", "xlsx", "xls", "xlsm", "pptx"] },
  // 右侧面板按文本预览的网页、配置和数据文件；代码文件（js、ts、py 等）按产品决定不登记。
  {
    name: "Data",
    extensions: ["html", "xml", "yaml", "yml", "toml", "ini", "conf", "sql"],
  },
];

// 全用户安装（HKLM）修复历史脏默认值时，按优先级探测本机真实存在的原系统 / Office ProgID。
// 若探测命中则恢复该 ProgID（保住 Office ShellNew 等右键新建模板），未命中则删除脏默认值。
export const WINDOWS_HKLM_RESTORE_CANDIDATES = Object.freeze({
  pdf: ["KWPS.PDF.9", "AcroExch.Document.DC", "MSEdgePDF"],
  png: ["pngfile"],
  jpg: ["jpegfile"],
  jpeg: ["jpegfile"],
  gif: ["giffile"],
  svg: ["svgfile"],
  mp4: ["WMP11.AssocFile.MP4"],
  m4v: ["WMP11.AssocFile.MP4"],
  mov: ["WMP11.AssocFile.MOV"],
  txt: ["txtfile", "txtfilelegacy"],
  csv: ["Excel.CSV"],
  docx: ["Word.Document.12", "WPS.Docx.6"],
  xlsx: ["Excel.Sheet.12", "ET.Xlsx.6"],
  xls: ["Excel.Sheet.8", "ET.Xls.6"],
  xlsm: ["Excel.SheetMacroEnabled.12", "ET.Xlsm.6"],
  pptx: ["PowerPoint.Show.12", "WPP.PPTX.6"],
  html: ["htmlfile"],
  xml: ["xmlfile"],
  ini: ["inifile"],
});

const LEGACY_DIRTY_PRODUCT_PREFIXES = [
  "ZCode",
  "ZCode Preview",
  "Zeno",
  "Zeno Preview",
];

const EXTENSIONS = new Set(
  ATTACHMENT_FILE_ASSOCIATION_GROUPS.flatMap((group) => group.extensions),
);

/**
 * macOS / Linux 使用的 electron-builder fileAssociations 配置。
 * 注意：role / rank 在 electron-builder 中仅对 macOS 生效；Windows 禁止使用 electron-builder
 * 内置的 fileAssociations（其 FileAssociation.nsh 会覆写 Software\Classes\.<ext> 默认值），
 * 改为由本文件生成的 build/attachment-file-associations.nsh 在 installer.nsh 中只写 OpenWithProgids。
 */
export function buildAttachmentFileAssociations(productName) {
  return ATTACHMENT_FILE_ASSOCIATION_GROUPS.map((group) => ({
    ext: group.extensions,
    name: `${productName} ${group.name}`,
    role: "Viewer",
    rank: "Alternate",
  }));
}

/** Windows 侧无空格且按 appId 隔离的 ProgID（如 dev.zeno.app.Office / dev.zeno.app.preview.Office）。 */
export function buildWindowsAttachmentProgId(appId, groupName) {
  return `${appId}.${groupName}`;
}

/** 曾由旧版 electron-builder FileAssociation.nsh 写入的脏默认 ProgID 名称集合。 */
export function buildLegacyDirtyFileAssociationNames(groupName) {
  return LEGACY_DIRTY_PRODUCT_PREFIXES.map(
    (prefix) => `${prefix} ${groupName}`,
  );
}

export function hasAttachmentFileAssociationExtension(path) {
  const match = /\.([^./\\]+)$/u.exec(path);
  return Boolean(match && EXTENSIONS.has(match[1].toLowerCase()));
}

function renderAllUsersRepairMacro(macroName, labelPrefix, includeLegacy) {
  const lines = [`!macro ${macroName}`];
  for (const group of ATTACHMENT_FILE_ASSOCIATION_GROUPS) {
    for (const ext of group.extensions) {
      const doneLabel = `zfaAllDone_${labelPrefix}_${ext}`;
      const dirtyLabel = `zfaAllDirty_${labelPrefix}_${ext}`;
      lines.push(
        `  ClearErrors`,
        `  ReadRegStr $R0 SHELL_CONTEXT "\${ZCODE_FILE_ASSOC_CLASSES_ROOT}\\.${ext}" ""`,
        `  IfErrors ${doneLabel}`,
        `  StrCmp $R0 "" ${doneLabel}`,
        `  StrCmp $R0 "\${APP_ID}.${group.name}" ${dirtyLabel}`,
        `  StrCmp $R0 "\${PRODUCT_NAME} ${group.name}" ${dirtyLabel}`,
      );
      if (includeLegacy) {
        for (const legacyName of buildLegacyDirtyFileAssociationNames(
          group.name,
        )) {
          lines.push(`  StrCmp $R0 "${legacyName}" ${dirtyLabel}`);
        }
      }
      lines.push(`  Goto ${doneLabel}`, `  ${dirtyLabel}:`);
      const candidates = WINDOWS_HKLM_RESTORE_CANDIDATES[ext] ?? [];
      for (const [candidateIndex, candidate] of candidates.entries()) {
        lines.push(
          `    !insertmacro ZCodeTryRestoreShellContextProgId "${ext}" "${candidate}" ${doneLabel} "${labelPrefix}_${ext}_${candidateIndex}"`,
        );
      }
      lines.push(
        `    DeleteRegValue SHELL_CONTEXT "\${ZCODE_FILE_ASSOC_CLASSES_ROOT}\\.${ext}" ""`,
        `  ${doneLabel}:`,
      );
    }
  }
  lines.push("!macroend");
  return lines;
}

/**
 * 从 ATTACHMENT_FILE_ASSOCIATION_GROUPS 单一事实源生成 Windows NSIS 安全文件关联片段。
 * - 只注册 Software\Classes\${APP_ID}.<Group> 和 Software\Classes\.<ext>\OpenWithProgids；
 * - 绝不把 Zeno/ZCode 写入 Software\Classes\.<ext> 的 (default)；
 * - 安装时自愈历史上被旧版 ZCode/Zeno 覆盖的脏 (default)，第三方默认值原样保留。
 */
export function renderWindowsAttachmentFileAssociationsNsh() {
  const lines = [
    "; Auto-generated from packages/desktop/scripts/attachment-file-associations.mjs.",
    "; Do not edit manually; regenerate via:",
    ";   node packages/desktop/scripts/attachment-file-associations.mjs --write-nsis",
    ";",
    "; 修复原因：electron-builder 内置 FileAssociation.nsh 的 APP_ASSOCIATE 会无条件覆写",
    "; Software\\Classes\\.<ext> 的 (default)，导致覆盖微软 Office 原有的 Word.Document.12 等 ProgID",
    "; 并使资源管理器右键「新建」中的 Office ShellNew 模板失效，且卸载不清理残留默认值。",
    "; 此处改由仓库源码自管：仅登记 OpenWithProgids（备选打开方式），并在命中历史脏值时安全自愈。",
    "",
    "!ifndef ZCODE_FILE_ASSOC_CLASSES_ROOT",
    '  !define ZCODE_FILE_ASSOC_CLASSES_ROOT "Software\\Classes"',
    "!endif",
    "!ifndef ZCODE_FILE_ASSOC_HKCU_CLASSES_ROOT",
    '  !define ZCODE_FILE_ASSOC_HKCU_CLASSES_ROOT "Software\\Classes"',
    "!endif",
    "",
    "!macro ZCodeEnsureFileAssocProductName",
    "  !ifndef PRODUCT_NAME",
    '    !define PRODUCT_NAME "${APP_FILENAME}"',
    "  !endif",
    "!macroend",
    "",
    "!macro ZCodeNotifyFileAssociationsChanged",
    "  !ifndef ZCODE_FILE_ASSOC_SKIP_SHELL_NOTIFY",
    "    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)'",
    "  !endif",
    "!macroend",
    "",
    "!macro ZCodeTryRestoreShellContextProgId EXT CANDIDATE RESTORED_LABEL LABEL_ID",
    "  ClearErrors",
    '  EnumRegKey $R2 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\\${CANDIDATE}" 0',
    "  IfErrors zfaCandMiss_${LABEL_ID}",
    '  StrCmp $R2 "" zfaCandMiss_${LABEL_ID}',
    '  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\\.${EXT}" "" "${CANDIDATE}"',
    "  Goto ${RESTORED_LABEL}",
    "  zfaCandMiss_${LABEL_ID}:",
    "!macroend",
    "",
    "!macro ZCodeRepairHkcuDirtyDefault EXT GROUP_NAME INCLUDE_LEGACY LABEL_ID",
    "  ClearErrors",
    '  ReadRegStr $R0 HKCU "${ZCODE_FILE_ASSOC_HKCU_CLASSES_ROOT}\\.${EXT}" ""',
    "  IfErrors zfaHkcuDone_${LABEL_ID}",
    '  StrCmp $R0 "" zfaHkcuDone_${LABEL_ID}',
    '  StrCmp $R0 "${APP_ID}.${GROUP_NAME}" zfaHkcuDelete_${LABEL_ID}',
    '  StrCmp $R0 "${PRODUCT_NAME} ${GROUP_NAME}" zfaHkcuDelete_${LABEL_ID}',
    '  !if "${INCLUDE_LEGACY}" == "1"',
    ...LEGACY_DIRTY_PRODUCT_PREFIXES.map(
      (prefix) =>
        `    StrCmp $R0 "${prefix} \${GROUP_NAME}" zfaHkcuDelete_\${LABEL_ID}`,
    ),
    "  !endif",
    "  Goto zfaHkcuDone_${LABEL_ID}",
    "  zfaHkcuDelete_${LABEL_ID}:",
    '    DeleteRegValue HKCU "${ZCODE_FILE_ASSOC_HKCU_CLASSES_ROOT}\\.${EXT}" ""',
    "  zfaHkcuDone_${LABEL_ID}:",
    "!macroend",
    "",
    "!macro ZCodeRegisterAttachmentProgId GROUP_NAME",
    '  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\\${APP_ID}.${GROUP_NAME}" "" "${PRODUCT_NAME} ${GROUP_NAME}"',
    '  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\\${APP_ID}.${GROUP_NAME}\\DefaultIcon" "" "$appExe,0"',
    '  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\\${APP_ID}.${GROUP_NAME}\\shell" "" "open"',
    '  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\\${APP_ID}.${GROUP_NAME}\\shell\\open" "" "Open with ${PRODUCT_NAME}"',
    '  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\\${APP_ID}.${GROUP_NAME}\\shell\\open" "FriendlyAppName" "${PRODUCT_NAME}"',
    '  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\\${APP_ID}.${GROUP_NAME}\\shell\\open\\command" "" `"$appExe" "%1"`',
    "!macroend",
    "",
    "!macro ZCodeRegisterAttachmentExtension EXT GROUP_NAME",
    '  WriteRegNone SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\\.${EXT}\\OpenWithProgids" "${APP_ID}.${GROUP_NAME}"',
    "!macroend",
    "",
    "!macro ZCodeUnregisterAttachmentProgId GROUP_NAME",
    '  DeleteRegKey SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\\${APP_ID}.${GROUP_NAME}"',
    "!macroend",
    "",
    "!macro ZCodeUnregisterAttachmentExtension EXT GROUP_NAME",
    '  DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\\.${EXT}\\OpenWithProgids" "${APP_ID}.${GROUP_NAME}"',
    "!macroend",
    "",
    ...renderAllUsersRepairMacro(
      "ZCodeRepairAllUsersInstallDirtyDefaults",
      "inst",
      true,
    ),
    "",
    ...renderAllUsersRepairMacro(
      "ZCodeRepairAllUsersUninstallDirtyDefaults",
      "uninst",
      false,
    ),
    "",
    "!macro ZCodeRegisterAttachmentFileAssociations",
    "  !insertmacro ZCodeEnsureFileAssocProductName",
    "  Push $R0",
    "  Push $R2",
    "  ; 1. 清理 HKCU 中旧版 ZCode/Zeno 写入的脏默认值，使 HKCR 透明回退到 HKLM。",
    ...ATTACHMENT_FILE_ASSOCIATION_GROUPS.flatMap((group) =>
      group.extensions.map(
        (ext) =>
          `  !insertmacro ZCodeRepairHkcuDirtyDefault "${ext}" "${group.name}" "1" "inst_${ext}"`,
      ),
    ),
    "  ; 2. 仅全用户安装（HKLM）时修复 HKLM 中的脏默认值：存在原系统/Office ProgID 则恢复，否则删除。",
    "  !ifdef ZCODE_FILE_ASSOC_SIMULATE_ALL_USERS",
    "    !insertmacro ZCodeRepairAllUsersInstallDirtyDefaults",
    "  !else",
    "    !ifdef FOLDERID_UserProgramFiles",
    '      ${if} $installMode == "all"',
    "        !insertmacro ZCodeRepairAllUsersInstallDirtyDefaults",
    "      ${endIf}",
    "    !endif",
    "  !endif",
    "  ; 3. 注册当前应用隔离的 ProgID 与 OpenWithProgids 备选打开方式（不写 .<ext> 默认值）。",
    ...ATTACHMENT_FILE_ASSOCIATION_GROUPS.map(
      (group) => `  !insertmacro ZCodeRegisterAttachmentProgId "${group.name}"`,
    ),
    ...ATTACHMENT_FILE_ASSOCIATION_GROUPS.flatMap((group) =>
      group.extensions.map(
        (ext) =>
          `  !insertmacro ZCodeRegisterAttachmentExtension "${ext}" "${group.name}"`,
      ),
    ),
    "  Pop $R2",
    "  Pop $R0",
    "  !insertmacro ZCodeNotifyFileAssociationsChanged",
    "!macroend",
    "",
    "!macro ZCodeUnregisterAttachmentFileAssociations",
    "  !insertmacro ZCodeEnsureFileAssocProductName",
    "  Push $R0",
    "  Push $R2",
    "  ; 1. 仅移除当前应用的 OpenWithProgids 值与 ProgID 键，保留其他应用与第三方默认关联。",
    ...ATTACHMENT_FILE_ASSOCIATION_GROUPS.flatMap((group) =>
      group.extensions.map(
        (ext) =>
          `  !insertmacro ZCodeUnregisterAttachmentExtension "${ext}" "${group.name}"`,
      ),
    ),
    ...ATTACHMENT_FILE_ASSOCIATION_GROUPS.map(
      (group) =>
        `  !insertmacro ZCodeUnregisterAttachmentProgId "${group.name}"`,
    ),
    "  ; 2. 若默认值仍指向当前应用，卸载时一并清理恢复，避免留下悬空 ProgID。",
    ...ATTACHMENT_FILE_ASSOCIATION_GROUPS.flatMap((group) =>
      group.extensions.map(
        (ext) =>
          `  !insertmacro ZCodeRepairHkcuDirtyDefault "${ext}" "${group.name}" "0" "uninst_${ext}"`,
      ),
    ),
    "  !ifdef ZCODE_FILE_ASSOC_SIMULATE_ALL_USERS",
    "    !insertmacro ZCodeRepairAllUsersUninstallDirtyDefaults",
    "  !else",
    "    !ifdef FOLDERID_UserProgramFiles",
    '      ${if} $installMode == "all"',
    "        !insertmacro ZCodeRepairAllUsersUninstallDirtyDefaults",
    "      ${endIf}",
    "    !endif",
    "  !endif",
    "  Pop $R2",
    "  Pop $R0",
    "  !insertmacro ZCodeNotifyFileAssociationsChanged",
    "!macroend",
    "",
  ];

  return lines.join("\n");
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && resolve(process.argv[1]) === currentFilePath) {
  if (process.argv.includes("--write-nsis")) {
    const outputPath = resolve(
      dirname(currentFilePath),
      "../build/attachment-file-associations.nsh",
    );
    writeFileSync(
      outputPath,
      renderWindowsAttachmentFileAssociationsNsh(),
      "utf8",
    );
    process.stdout.write(`Generated ${outputPath}\n`);
  }
}
