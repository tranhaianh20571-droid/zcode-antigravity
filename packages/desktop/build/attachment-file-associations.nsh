; Auto-generated from packages/desktop/scripts/attachment-file-associations.mjs.
; Do not edit manually; regenerate via:
;   node packages/desktop/scripts/attachment-file-associations.mjs --write-nsis
;
; 修复原因：electron-builder 内置 FileAssociation.nsh 的 APP_ASSOCIATE 会无条件覆写
; Software\Classes\.<ext> 的 (default)，导致覆盖微软 Office 原有的 Word.Document.12 等 ProgID
; 并使资源管理器右键「新建」中的 Office ShellNew 模板失效，且卸载不清理残留默认值。
; 此处改由仓库源码自管：仅登记 OpenWithProgids（备选打开方式），并在命中历史脏值时安全自愈。

!ifndef ZCODE_FILE_ASSOC_CLASSES_ROOT
  !define ZCODE_FILE_ASSOC_CLASSES_ROOT "Software\Classes"
!endif
!ifndef ZCODE_FILE_ASSOC_HKCU_CLASSES_ROOT
  !define ZCODE_FILE_ASSOC_HKCU_CLASSES_ROOT "Software\Classes"
!endif

!macro ZCodeEnsureFileAssocProductName
  !ifndef PRODUCT_NAME
    !define PRODUCT_NAME "${APP_FILENAME}"
  !endif
!macroend

!macro ZCodeNotifyFileAssociationsChanged
  !ifndef ZCODE_FILE_ASSOC_SKIP_SHELL_NOTIFY
    System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0x1000, p 0, p 0)'
  !endif
!macroend

!macro ZCodeTryRestoreShellContextProgId EXT CANDIDATE RESTORED_LABEL LABEL_ID
  ClearErrors
  EnumRegKey $R2 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\${CANDIDATE}" 0
  IfErrors zfaCandMiss_${LABEL_ID}
  StrCmp $R2 "" zfaCandMiss_${LABEL_ID}
  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.${EXT}" "" "${CANDIDATE}"
  Goto ${RESTORED_LABEL}
  zfaCandMiss_${LABEL_ID}:
!macroend

!macro ZCodeRepairHkcuDirtyDefault EXT GROUP_NAME INCLUDE_LEGACY LABEL_ID
  ClearErrors
  ReadRegStr $R0 HKCU "${ZCODE_FILE_ASSOC_HKCU_CLASSES_ROOT}\.${EXT}" ""
  IfErrors zfaHkcuDone_${LABEL_ID}
  StrCmp $R0 "" zfaHkcuDone_${LABEL_ID}
  StrCmp $R0 "${APP_ID}.${GROUP_NAME}" zfaHkcuDelete_${LABEL_ID}
  StrCmp $R0 "${PRODUCT_NAME} ${GROUP_NAME}" zfaHkcuDelete_${LABEL_ID}
  !if "${INCLUDE_LEGACY}" == "1"
    StrCmp $R0 "ZCode ${GROUP_NAME}" zfaHkcuDelete_${LABEL_ID}
    StrCmp $R0 "ZCode Preview ${GROUP_NAME}" zfaHkcuDelete_${LABEL_ID}
    StrCmp $R0 "Zeno ${GROUP_NAME}" zfaHkcuDelete_${LABEL_ID}
    StrCmp $R0 "Zeno Preview ${GROUP_NAME}" zfaHkcuDelete_${LABEL_ID}
  !endif
  Goto zfaHkcuDone_${LABEL_ID}
  zfaHkcuDelete_${LABEL_ID}:
    DeleteRegValue HKCU "${ZCODE_FILE_ASSOC_HKCU_CLASSES_ROOT}\.${EXT}" ""
  zfaHkcuDone_${LABEL_ID}:
!macroend

!macro ZCodeRegisterAttachmentProgId GROUP_NAME
  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\${APP_ID}.${GROUP_NAME}" "" "${PRODUCT_NAME} ${GROUP_NAME}"
  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\${APP_ID}.${GROUP_NAME}\DefaultIcon" "" "$appExe,0"
  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\${APP_ID}.${GROUP_NAME}\shell" "" "open"
  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\${APP_ID}.${GROUP_NAME}\shell\open" "" "Open with ${PRODUCT_NAME}"
  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\${APP_ID}.${GROUP_NAME}\shell\open" "FriendlyAppName" "${PRODUCT_NAME}"
  WriteRegStr SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\${APP_ID}.${GROUP_NAME}\shell\open\command" "" `"$appExe" "%1"`
!macroend

!macro ZCodeRegisterAttachmentExtension EXT GROUP_NAME
  WriteRegNone SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.${EXT}\OpenWithProgids" "${APP_ID}.${GROUP_NAME}"
!macroend

!macro ZCodeUnregisterAttachmentProgId GROUP_NAME
  DeleteRegKey SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\${APP_ID}.${GROUP_NAME}"
!macroend

!macro ZCodeUnregisterAttachmentExtension EXT GROUP_NAME
  DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.${EXT}\OpenWithProgids" "${APP_ID}.${GROUP_NAME}"
!macroend

!macro ZCodeRepairAllUsersInstallDirtyDefaults
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.pdf" ""
  IfErrors zfaAllDone_inst_pdf
  StrCmp $R0 "" zfaAllDone_inst_pdf
  StrCmp $R0 "${APP_ID}.PDF" zfaAllDirty_inst_pdf
  StrCmp $R0 "${PRODUCT_NAME} PDF" zfaAllDirty_inst_pdf
  StrCmp $R0 "ZCode PDF" zfaAllDirty_inst_pdf
  StrCmp $R0 "ZCode Preview PDF" zfaAllDirty_inst_pdf
  StrCmp $R0 "Zeno PDF" zfaAllDirty_inst_pdf
  StrCmp $R0 "Zeno Preview PDF" zfaAllDirty_inst_pdf
  Goto zfaAllDone_inst_pdf
  zfaAllDirty_inst_pdf:
    !insertmacro ZCodeTryRestoreShellContextProgId "pdf" "KWPS.PDF.9" zfaAllDone_inst_pdf "inst_pdf_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "pdf" "AcroExch.Document.DC" zfaAllDone_inst_pdf "inst_pdf_1"
    !insertmacro ZCodeTryRestoreShellContextProgId "pdf" "MSEdgePDF" zfaAllDone_inst_pdf "inst_pdf_2"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.pdf" ""
  zfaAllDone_inst_pdf:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.png" ""
  IfErrors zfaAllDone_inst_png
  StrCmp $R0 "" zfaAllDone_inst_png
  StrCmp $R0 "${APP_ID}.Image" zfaAllDirty_inst_png
  StrCmp $R0 "${PRODUCT_NAME} Image" zfaAllDirty_inst_png
  StrCmp $R0 "ZCode Image" zfaAllDirty_inst_png
  StrCmp $R0 "ZCode Preview Image" zfaAllDirty_inst_png
  StrCmp $R0 "Zeno Image" zfaAllDirty_inst_png
  StrCmp $R0 "Zeno Preview Image" zfaAllDirty_inst_png
  Goto zfaAllDone_inst_png
  zfaAllDirty_inst_png:
    !insertmacro ZCodeTryRestoreShellContextProgId "png" "pngfile" zfaAllDone_inst_png "inst_png_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.png" ""
  zfaAllDone_inst_png:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.jpg" ""
  IfErrors zfaAllDone_inst_jpg
  StrCmp $R0 "" zfaAllDone_inst_jpg
  StrCmp $R0 "${APP_ID}.Image" zfaAllDirty_inst_jpg
  StrCmp $R0 "${PRODUCT_NAME} Image" zfaAllDirty_inst_jpg
  StrCmp $R0 "ZCode Image" zfaAllDirty_inst_jpg
  StrCmp $R0 "ZCode Preview Image" zfaAllDirty_inst_jpg
  StrCmp $R0 "Zeno Image" zfaAllDirty_inst_jpg
  StrCmp $R0 "Zeno Preview Image" zfaAllDirty_inst_jpg
  Goto zfaAllDone_inst_jpg
  zfaAllDirty_inst_jpg:
    !insertmacro ZCodeTryRestoreShellContextProgId "jpg" "jpegfile" zfaAllDone_inst_jpg "inst_jpg_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.jpg" ""
  zfaAllDone_inst_jpg:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.jpeg" ""
  IfErrors zfaAllDone_inst_jpeg
  StrCmp $R0 "" zfaAllDone_inst_jpeg
  StrCmp $R0 "${APP_ID}.Image" zfaAllDirty_inst_jpeg
  StrCmp $R0 "${PRODUCT_NAME} Image" zfaAllDirty_inst_jpeg
  StrCmp $R0 "ZCode Image" zfaAllDirty_inst_jpeg
  StrCmp $R0 "ZCode Preview Image" zfaAllDirty_inst_jpeg
  StrCmp $R0 "Zeno Image" zfaAllDirty_inst_jpeg
  StrCmp $R0 "Zeno Preview Image" zfaAllDirty_inst_jpeg
  Goto zfaAllDone_inst_jpeg
  zfaAllDirty_inst_jpeg:
    !insertmacro ZCodeTryRestoreShellContextProgId "jpeg" "jpegfile" zfaAllDone_inst_jpeg "inst_jpeg_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.jpeg" ""
  zfaAllDone_inst_jpeg:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.gif" ""
  IfErrors zfaAllDone_inst_gif
  StrCmp $R0 "" zfaAllDone_inst_gif
  StrCmp $R0 "${APP_ID}.Image" zfaAllDirty_inst_gif
  StrCmp $R0 "${PRODUCT_NAME} Image" zfaAllDirty_inst_gif
  StrCmp $R0 "ZCode Image" zfaAllDirty_inst_gif
  StrCmp $R0 "ZCode Preview Image" zfaAllDirty_inst_gif
  StrCmp $R0 "Zeno Image" zfaAllDirty_inst_gif
  StrCmp $R0 "Zeno Preview Image" zfaAllDirty_inst_gif
  Goto zfaAllDone_inst_gif
  zfaAllDirty_inst_gif:
    !insertmacro ZCodeTryRestoreShellContextProgId "gif" "giffile" zfaAllDone_inst_gif "inst_gif_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.gif" ""
  zfaAllDone_inst_gif:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.webp" ""
  IfErrors zfaAllDone_inst_webp
  StrCmp $R0 "" zfaAllDone_inst_webp
  StrCmp $R0 "${APP_ID}.Image" zfaAllDirty_inst_webp
  StrCmp $R0 "${PRODUCT_NAME} Image" zfaAllDirty_inst_webp
  StrCmp $R0 "ZCode Image" zfaAllDirty_inst_webp
  StrCmp $R0 "ZCode Preview Image" zfaAllDirty_inst_webp
  StrCmp $R0 "Zeno Image" zfaAllDirty_inst_webp
  StrCmp $R0 "Zeno Preview Image" zfaAllDirty_inst_webp
  Goto zfaAllDone_inst_webp
  zfaAllDirty_inst_webp:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.webp" ""
  zfaAllDone_inst_webp:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.svg" ""
  IfErrors zfaAllDone_inst_svg
  StrCmp $R0 "" zfaAllDone_inst_svg
  StrCmp $R0 "${APP_ID}.Image" zfaAllDirty_inst_svg
  StrCmp $R0 "${PRODUCT_NAME} Image" zfaAllDirty_inst_svg
  StrCmp $R0 "ZCode Image" zfaAllDirty_inst_svg
  StrCmp $R0 "ZCode Preview Image" zfaAllDirty_inst_svg
  StrCmp $R0 "Zeno Image" zfaAllDirty_inst_svg
  StrCmp $R0 "Zeno Preview Image" zfaAllDirty_inst_svg
  Goto zfaAllDone_inst_svg
  zfaAllDirty_inst_svg:
    !insertmacro ZCodeTryRestoreShellContextProgId "svg" "svgfile" zfaAllDone_inst_svg "inst_svg_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.svg" ""
  zfaAllDone_inst_svg:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.mp4" ""
  IfErrors zfaAllDone_inst_mp4
  StrCmp $R0 "" zfaAllDone_inst_mp4
  StrCmp $R0 "${APP_ID}.Video" zfaAllDirty_inst_mp4
  StrCmp $R0 "${PRODUCT_NAME} Video" zfaAllDirty_inst_mp4
  StrCmp $R0 "ZCode Video" zfaAllDirty_inst_mp4
  StrCmp $R0 "ZCode Preview Video" zfaAllDirty_inst_mp4
  StrCmp $R0 "Zeno Video" zfaAllDirty_inst_mp4
  StrCmp $R0 "Zeno Preview Video" zfaAllDirty_inst_mp4
  Goto zfaAllDone_inst_mp4
  zfaAllDirty_inst_mp4:
    !insertmacro ZCodeTryRestoreShellContextProgId "mp4" "WMP11.AssocFile.MP4" zfaAllDone_inst_mp4 "inst_mp4_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.mp4" ""
  zfaAllDone_inst_mp4:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.m4v" ""
  IfErrors zfaAllDone_inst_m4v
  StrCmp $R0 "" zfaAllDone_inst_m4v
  StrCmp $R0 "${APP_ID}.Video" zfaAllDirty_inst_m4v
  StrCmp $R0 "${PRODUCT_NAME} Video" zfaAllDirty_inst_m4v
  StrCmp $R0 "ZCode Video" zfaAllDirty_inst_m4v
  StrCmp $R0 "ZCode Preview Video" zfaAllDirty_inst_m4v
  StrCmp $R0 "Zeno Video" zfaAllDirty_inst_m4v
  StrCmp $R0 "Zeno Preview Video" zfaAllDirty_inst_m4v
  Goto zfaAllDone_inst_m4v
  zfaAllDirty_inst_m4v:
    !insertmacro ZCodeTryRestoreShellContextProgId "m4v" "WMP11.AssocFile.MP4" zfaAllDone_inst_m4v "inst_m4v_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.m4v" ""
  zfaAllDone_inst_m4v:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.mov" ""
  IfErrors zfaAllDone_inst_mov
  StrCmp $R0 "" zfaAllDone_inst_mov
  StrCmp $R0 "${APP_ID}.Video" zfaAllDirty_inst_mov
  StrCmp $R0 "${PRODUCT_NAME} Video" zfaAllDirty_inst_mov
  StrCmp $R0 "ZCode Video" zfaAllDirty_inst_mov
  StrCmp $R0 "ZCode Preview Video" zfaAllDirty_inst_mov
  StrCmp $R0 "Zeno Video" zfaAllDirty_inst_mov
  StrCmp $R0 "Zeno Preview Video" zfaAllDirty_inst_mov
  Goto zfaAllDone_inst_mov
  zfaAllDirty_inst_mov:
    !insertmacro ZCodeTryRestoreShellContextProgId "mov" "WMP11.AssocFile.MOV" zfaAllDone_inst_mov "inst_mov_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.mov" ""
  zfaAllDone_inst_mov:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.webm" ""
  IfErrors zfaAllDone_inst_webm
  StrCmp $R0 "" zfaAllDone_inst_webm
  StrCmp $R0 "${APP_ID}.Video" zfaAllDirty_inst_webm
  StrCmp $R0 "${PRODUCT_NAME} Video" zfaAllDirty_inst_webm
  StrCmp $R0 "ZCode Video" zfaAllDirty_inst_webm
  StrCmp $R0 "ZCode Preview Video" zfaAllDirty_inst_webm
  StrCmp $R0 "Zeno Video" zfaAllDirty_inst_webm
  StrCmp $R0 "Zeno Preview Video" zfaAllDirty_inst_webm
  Goto zfaAllDone_inst_webm
  zfaAllDirty_inst_webm:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.webm" ""
  zfaAllDone_inst_webm:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.txt" ""
  IfErrors zfaAllDone_inst_txt
  StrCmp $R0 "" zfaAllDone_inst_txt
  StrCmp $R0 "${APP_ID}.Text" zfaAllDirty_inst_txt
  StrCmp $R0 "${PRODUCT_NAME} Text" zfaAllDirty_inst_txt
  StrCmp $R0 "ZCode Text" zfaAllDirty_inst_txt
  StrCmp $R0 "ZCode Preview Text" zfaAllDirty_inst_txt
  StrCmp $R0 "Zeno Text" zfaAllDirty_inst_txt
  StrCmp $R0 "Zeno Preview Text" zfaAllDirty_inst_txt
  Goto zfaAllDone_inst_txt
  zfaAllDirty_inst_txt:
    !insertmacro ZCodeTryRestoreShellContextProgId "txt" "txtfile" zfaAllDone_inst_txt "inst_txt_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "txt" "txtfilelegacy" zfaAllDone_inst_txt "inst_txt_1"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.txt" ""
  zfaAllDone_inst_txt:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.md" ""
  IfErrors zfaAllDone_inst_md
  StrCmp $R0 "" zfaAllDone_inst_md
  StrCmp $R0 "${APP_ID}.Text" zfaAllDirty_inst_md
  StrCmp $R0 "${PRODUCT_NAME} Text" zfaAllDirty_inst_md
  StrCmp $R0 "ZCode Text" zfaAllDirty_inst_md
  StrCmp $R0 "ZCode Preview Text" zfaAllDirty_inst_md
  StrCmp $R0 "Zeno Text" zfaAllDirty_inst_md
  StrCmp $R0 "Zeno Preview Text" zfaAllDirty_inst_md
  Goto zfaAllDone_inst_md
  zfaAllDirty_inst_md:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.md" ""
  zfaAllDone_inst_md:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.json" ""
  IfErrors zfaAllDone_inst_json
  StrCmp $R0 "" zfaAllDone_inst_json
  StrCmp $R0 "${APP_ID}.Text" zfaAllDirty_inst_json
  StrCmp $R0 "${PRODUCT_NAME} Text" zfaAllDirty_inst_json
  StrCmp $R0 "ZCode Text" zfaAllDirty_inst_json
  StrCmp $R0 "ZCode Preview Text" zfaAllDirty_inst_json
  StrCmp $R0 "Zeno Text" zfaAllDirty_inst_json
  StrCmp $R0 "Zeno Preview Text" zfaAllDirty_inst_json
  Goto zfaAllDone_inst_json
  zfaAllDirty_inst_json:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.json" ""
  zfaAllDone_inst_json:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.csv" ""
  IfErrors zfaAllDone_inst_csv
  StrCmp $R0 "" zfaAllDone_inst_csv
  StrCmp $R0 "${APP_ID}.Text" zfaAllDirty_inst_csv
  StrCmp $R0 "${PRODUCT_NAME} Text" zfaAllDirty_inst_csv
  StrCmp $R0 "ZCode Text" zfaAllDirty_inst_csv
  StrCmp $R0 "ZCode Preview Text" zfaAllDirty_inst_csv
  StrCmp $R0 "Zeno Text" zfaAllDirty_inst_csv
  StrCmp $R0 "Zeno Preview Text" zfaAllDirty_inst_csv
  Goto zfaAllDone_inst_csv
  zfaAllDirty_inst_csv:
    !insertmacro ZCodeTryRestoreShellContextProgId "csv" "Excel.CSV" zfaAllDone_inst_csv "inst_csv_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.csv" ""
  zfaAllDone_inst_csv:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.log" ""
  IfErrors zfaAllDone_inst_log
  StrCmp $R0 "" zfaAllDone_inst_log
  StrCmp $R0 "${APP_ID}.Text" zfaAllDirty_inst_log
  StrCmp $R0 "${PRODUCT_NAME} Text" zfaAllDirty_inst_log
  StrCmp $R0 "ZCode Text" zfaAllDirty_inst_log
  StrCmp $R0 "ZCode Preview Text" zfaAllDirty_inst_log
  StrCmp $R0 "Zeno Text" zfaAllDirty_inst_log
  StrCmp $R0 "Zeno Preview Text" zfaAllDirty_inst_log
  Goto zfaAllDone_inst_log
  zfaAllDirty_inst_log:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.log" ""
  zfaAllDone_inst_log:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.docx" ""
  IfErrors zfaAllDone_inst_docx
  StrCmp $R0 "" zfaAllDone_inst_docx
  StrCmp $R0 "${APP_ID}.Office" zfaAllDirty_inst_docx
  StrCmp $R0 "${PRODUCT_NAME} Office" zfaAllDirty_inst_docx
  StrCmp $R0 "ZCode Office" zfaAllDirty_inst_docx
  StrCmp $R0 "ZCode Preview Office" zfaAllDirty_inst_docx
  StrCmp $R0 "Zeno Office" zfaAllDirty_inst_docx
  StrCmp $R0 "Zeno Preview Office" zfaAllDirty_inst_docx
  Goto zfaAllDone_inst_docx
  zfaAllDirty_inst_docx:
    !insertmacro ZCodeTryRestoreShellContextProgId "docx" "Word.Document.12" zfaAllDone_inst_docx "inst_docx_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "docx" "WPS.Docx.6" zfaAllDone_inst_docx "inst_docx_1"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.docx" ""
  zfaAllDone_inst_docx:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xlsx" ""
  IfErrors zfaAllDone_inst_xlsx
  StrCmp $R0 "" zfaAllDone_inst_xlsx
  StrCmp $R0 "${APP_ID}.Office" zfaAllDirty_inst_xlsx
  StrCmp $R0 "${PRODUCT_NAME} Office" zfaAllDirty_inst_xlsx
  StrCmp $R0 "ZCode Office" zfaAllDirty_inst_xlsx
  StrCmp $R0 "ZCode Preview Office" zfaAllDirty_inst_xlsx
  StrCmp $R0 "Zeno Office" zfaAllDirty_inst_xlsx
  StrCmp $R0 "Zeno Preview Office" zfaAllDirty_inst_xlsx
  Goto zfaAllDone_inst_xlsx
  zfaAllDirty_inst_xlsx:
    !insertmacro ZCodeTryRestoreShellContextProgId "xlsx" "Excel.Sheet.12" zfaAllDone_inst_xlsx "inst_xlsx_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "xlsx" "ET.Xlsx.6" zfaAllDone_inst_xlsx "inst_xlsx_1"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xlsx" ""
  zfaAllDone_inst_xlsx:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xls" ""
  IfErrors zfaAllDone_inst_xls
  StrCmp $R0 "" zfaAllDone_inst_xls
  StrCmp $R0 "${APP_ID}.Office" zfaAllDirty_inst_xls
  StrCmp $R0 "${PRODUCT_NAME} Office" zfaAllDirty_inst_xls
  StrCmp $R0 "ZCode Office" zfaAllDirty_inst_xls
  StrCmp $R0 "ZCode Preview Office" zfaAllDirty_inst_xls
  StrCmp $R0 "Zeno Office" zfaAllDirty_inst_xls
  StrCmp $R0 "Zeno Preview Office" zfaAllDirty_inst_xls
  Goto zfaAllDone_inst_xls
  zfaAllDirty_inst_xls:
    !insertmacro ZCodeTryRestoreShellContextProgId "xls" "Excel.Sheet.8" zfaAllDone_inst_xls "inst_xls_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "xls" "ET.Xls.6" zfaAllDone_inst_xls "inst_xls_1"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xls" ""
  zfaAllDone_inst_xls:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xlsm" ""
  IfErrors zfaAllDone_inst_xlsm
  StrCmp $R0 "" zfaAllDone_inst_xlsm
  StrCmp $R0 "${APP_ID}.Office" zfaAllDirty_inst_xlsm
  StrCmp $R0 "${PRODUCT_NAME} Office" zfaAllDirty_inst_xlsm
  StrCmp $R0 "ZCode Office" zfaAllDirty_inst_xlsm
  StrCmp $R0 "ZCode Preview Office" zfaAllDirty_inst_xlsm
  StrCmp $R0 "Zeno Office" zfaAllDirty_inst_xlsm
  StrCmp $R0 "Zeno Preview Office" zfaAllDirty_inst_xlsm
  Goto zfaAllDone_inst_xlsm
  zfaAllDirty_inst_xlsm:
    !insertmacro ZCodeTryRestoreShellContextProgId "xlsm" "Excel.SheetMacroEnabled.12" zfaAllDone_inst_xlsm "inst_xlsm_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "xlsm" "ET.Xlsm.6" zfaAllDone_inst_xlsm "inst_xlsm_1"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xlsm" ""
  zfaAllDone_inst_xlsm:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.pptx" ""
  IfErrors zfaAllDone_inst_pptx
  StrCmp $R0 "" zfaAllDone_inst_pptx
  StrCmp $R0 "${APP_ID}.Office" zfaAllDirty_inst_pptx
  StrCmp $R0 "${PRODUCT_NAME} Office" zfaAllDirty_inst_pptx
  StrCmp $R0 "ZCode Office" zfaAllDirty_inst_pptx
  StrCmp $R0 "ZCode Preview Office" zfaAllDirty_inst_pptx
  StrCmp $R0 "Zeno Office" zfaAllDirty_inst_pptx
  StrCmp $R0 "Zeno Preview Office" zfaAllDirty_inst_pptx
  Goto zfaAllDone_inst_pptx
  zfaAllDirty_inst_pptx:
    !insertmacro ZCodeTryRestoreShellContextProgId "pptx" "PowerPoint.Show.12" zfaAllDone_inst_pptx "inst_pptx_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "pptx" "WPP.PPTX.6" zfaAllDone_inst_pptx "inst_pptx_1"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.pptx" ""
  zfaAllDone_inst_pptx:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.html" ""
  IfErrors zfaAllDone_inst_html
  StrCmp $R0 "" zfaAllDone_inst_html
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_inst_html
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_inst_html
  StrCmp $R0 "ZCode Data" zfaAllDirty_inst_html
  StrCmp $R0 "ZCode Preview Data" zfaAllDirty_inst_html
  StrCmp $R0 "Zeno Data" zfaAllDirty_inst_html
  StrCmp $R0 "Zeno Preview Data" zfaAllDirty_inst_html
  Goto zfaAllDone_inst_html
  zfaAllDirty_inst_html:
    !insertmacro ZCodeTryRestoreShellContextProgId "html" "htmlfile" zfaAllDone_inst_html "inst_html_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.html" ""
  zfaAllDone_inst_html:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xml" ""
  IfErrors zfaAllDone_inst_xml
  StrCmp $R0 "" zfaAllDone_inst_xml
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_inst_xml
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_inst_xml
  StrCmp $R0 "ZCode Data" zfaAllDirty_inst_xml
  StrCmp $R0 "ZCode Preview Data" zfaAllDirty_inst_xml
  StrCmp $R0 "Zeno Data" zfaAllDirty_inst_xml
  StrCmp $R0 "Zeno Preview Data" zfaAllDirty_inst_xml
  Goto zfaAllDone_inst_xml
  zfaAllDirty_inst_xml:
    !insertmacro ZCodeTryRestoreShellContextProgId "xml" "xmlfile" zfaAllDone_inst_xml "inst_xml_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xml" ""
  zfaAllDone_inst_xml:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.yaml" ""
  IfErrors zfaAllDone_inst_yaml
  StrCmp $R0 "" zfaAllDone_inst_yaml
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_inst_yaml
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_inst_yaml
  StrCmp $R0 "ZCode Data" zfaAllDirty_inst_yaml
  StrCmp $R0 "ZCode Preview Data" zfaAllDirty_inst_yaml
  StrCmp $R0 "Zeno Data" zfaAllDirty_inst_yaml
  StrCmp $R0 "Zeno Preview Data" zfaAllDirty_inst_yaml
  Goto zfaAllDone_inst_yaml
  zfaAllDirty_inst_yaml:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.yaml" ""
  zfaAllDone_inst_yaml:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.yml" ""
  IfErrors zfaAllDone_inst_yml
  StrCmp $R0 "" zfaAllDone_inst_yml
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_inst_yml
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_inst_yml
  StrCmp $R0 "ZCode Data" zfaAllDirty_inst_yml
  StrCmp $R0 "ZCode Preview Data" zfaAllDirty_inst_yml
  StrCmp $R0 "Zeno Data" zfaAllDirty_inst_yml
  StrCmp $R0 "Zeno Preview Data" zfaAllDirty_inst_yml
  Goto zfaAllDone_inst_yml
  zfaAllDirty_inst_yml:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.yml" ""
  zfaAllDone_inst_yml:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.toml" ""
  IfErrors zfaAllDone_inst_toml
  StrCmp $R0 "" zfaAllDone_inst_toml
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_inst_toml
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_inst_toml
  StrCmp $R0 "ZCode Data" zfaAllDirty_inst_toml
  StrCmp $R0 "ZCode Preview Data" zfaAllDirty_inst_toml
  StrCmp $R0 "Zeno Data" zfaAllDirty_inst_toml
  StrCmp $R0 "Zeno Preview Data" zfaAllDirty_inst_toml
  Goto zfaAllDone_inst_toml
  zfaAllDirty_inst_toml:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.toml" ""
  zfaAllDone_inst_toml:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.ini" ""
  IfErrors zfaAllDone_inst_ini
  StrCmp $R0 "" zfaAllDone_inst_ini
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_inst_ini
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_inst_ini
  StrCmp $R0 "ZCode Data" zfaAllDirty_inst_ini
  StrCmp $R0 "ZCode Preview Data" zfaAllDirty_inst_ini
  StrCmp $R0 "Zeno Data" zfaAllDirty_inst_ini
  StrCmp $R0 "Zeno Preview Data" zfaAllDirty_inst_ini
  Goto zfaAllDone_inst_ini
  zfaAllDirty_inst_ini:
    !insertmacro ZCodeTryRestoreShellContextProgId "ini" "inifile" zfaAllDone_inst_ini "inst_ini_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.ini" ""
  zfaAllDone_inst_ini:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.conf" ""
  IfErrors zfaAllDone_inst_conf
  StrCmp $R0 "" zfaAllDone_inst_conf
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_inst_conf
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_inst_conf
  StrCmp $R0 "ZCode Data" zfaAllDirty_inst_conf
  StrCmp $R0 "ZCode Preview Data" zfaAllDirty_inst_conf
  StrCmp $R0 "Zeno Data" zfaAllDirty_inst_conf
  StrCmp $R0 "Zeno Preview Data" zfaAllDirty_inst_conf
  Goto zfaAllDone_inst_conf
  zfaAllDirty_inst_conf:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.conf" ""
  zfaAllDone_inst_conf:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.sql" ""
  IfErrors zfaAllDone_inst_sql
  StrCmp $R0 "" zfaAllDone_inst_sql
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_inst_sql
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_inst_sql
  StrCmp $R0 "ZCode Data" zfaAllDirty_inst_sql
  StrCmp $R0 "ZCode Preview Data" zfaAllDirty_inst_sql
  StrCmp $R0 "Zeno Data" zfaAllDirty_inst_sql
  StrCmp $R0 "Zeno Preview Data" zfaAllDirty_inst_sql
  Goto zfaAllDone_inst_sql
  zfaAllDirty_inst_sql:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.sql" ""
  zfaAllDone_inst_sql:
!macroend

!macro ZCodeRepairAllUsersUninstallDirtyDefaults
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.pdf" ""
  IfErrors zfaAllDone_uninst_pdf
  StrCmp $R0 "" zfaAllDone_uninst_pdf
  StrCmp $R0 "${APP_ID}.PDF" zfaAllDirty_uninst_pdf
  StrCmp $R0 "${PRODUCT_NAME} PDF" zfaAllDirty_uninst_pdf
  Goto zfaAllDone_uninst_pdf
  zfaAllDirty_uninst_pdf:
    !insertmacro ZCodeTryRestoreShellContextProgId "pdf" "KWPS.PDF.9" zfaAllDone_uninst_pdf "uninst_pdf_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "pdf" "AcroExch.Document.DC" zfaAllDone_uninst_pdf "uninst_pdf_1"
    !insertmacro ZCodeTryRestoreShellContextProgId "pdf" "MSEdgePDF" zfaAllDone_uninst_pdf "uninst_pdf_2"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.pdf" ""
  zfaAllDone_uninst_pdf:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.png" ""
  IfErrors zfaAllDone_uninst_png
  StrCmp $R0 "" zfaAllDone_uninst_png
  StrCmp $R0 "${APP_ID}.Image" zfaAllDirty_uninst_png
  StrCmp $R0 "${PRODUCT_NAME} Image" zfaAllDirty_uninst_png
  Goto zfaAllDone_uninst_png
  zfaAllDirty_uninst_png:
    !insertmacro ZCodeTryRestoreShellContextProgId "png" "pngfile" zfaAllDone_uninst_png "uninst_png_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.png" ""
  zfaAllDone_uninst_png:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.jpg" ""
  IfErrors zfaAllDone_uninst_jpg
  StrCmp $R0 "" zfaAllDone_uninst_jpg
  StrCmp $R0 "${APP_ID}.Image" zfaAllDirty_uninst_jpg
  StrCmp $R0 "${PRODUCT_NAME} Image" zfaAllDirty_uninst_jpg
  Goto zfaAllDone_uninst_jpg
  zfaAllDirty_uninst_jpg:
    !insertmacro ZCodeTryRestoreShellContextProgId "jpg" "jpegfile" zfaAllDone_uninst_jpg "uninst_jpg_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.jpg" ""
  zfaAllDone_uninst_jpg:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.jpeg" ""
  IfErrors zfaAllDone_uninst_jpeg
  StrCmp $R0 "" zfaAllDone_uninst_jpeg
  StrCmp $R0 "${APP_ID}.Image" zfaAllDirty_uninst_jpeg
  StrCmp $R0 "${PRODUCT_NAME} Image" zfaAllDirty_uninst_jpeg
  Goto zfaAllDone_uninst_jpeg
  zfaAllDirty_uninst_jpeg:
    !insertmacro ZCodeTryRestoreShellContextProgId "jpeg" "jpegfile" zfaAllDone_uninst_jpeg "uninst_jpeg_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.jpeg" ""
  zfaAllDone_uninst_jpeg:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.gif" ""
  IfErrors zfaAllDone_uninst_gif
  StrCmp $R0 "" zfaAllDone_uninst_gif
  StrCmp $R0 "${APP_ID}.Image" zfaAllDirty_uninst_gif
  StrCmp $R0 "${PRODUCT_NAME} Image" zfaAllDirty_uninst_gif
  Goto zfaAllDone_uninst_gif
  zfaAllDirty_uninst_gif:
    !insertmacro ZCodeTryRestoreShellContextProgId "gif" "giffile" zfaAllDone_uninst_gif "uninst_gif_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.gif" ""
  zfaAllDone_uninst_gif:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.webp" ""
  IfErrors zfaAllDone_uninst_webp
  StrCmp $R0 "" zfaAllDone_uninst_webp
  StrCmp $R0 "${APP_ID}.Image" zfaAllDirty_uninst_webp
  StrCmp $R0 "${PRODUCT_NAME} Image" zfaAllDirty_uninst_webp
  Goto zfaAllDone_uninst_webp
  zfaAllDirty_uninst_webp:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.webp" ""
  zfaAllDone_uninst_webp:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.svg" ""
  IfErrors zfaAllDone_uninst_svg
  StrCmp $R0 "" zfaAllDone_uninst_svg
  StrCmp $R0 "${APP_ID}.Image" zfaAllDirty_uninst_svg
  StrCmp $R0 "${PRODUCT_NAME} Image" zfaAllDirty_uninst_svg
  Goto zfaAllDone_uninst_svg
  zfaAllDirty_uninst_svg:
    !insertmacro ZCodeTryRestoreShellContextProgId "svg" "svgfile" zfaAllDone_uninst_svg "uninst_svg_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.svg" ""
  zfaAllDone_uninst_svg:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.mp4" ""
  IfErrors zfaAllDone_uninst_mp4
  StrCmp $R0 "" zfaAllDone_uninst_mp4
  StrCmp $R0 "${APP_ID}.Video" zfaAllDirty_uninst_mp4
  StrCmp $R0 "${PRODUCT_NAME} Video" zfaAllDirty_uninst_mp4
  Goto zfaAllDone_uninst_mp4
  zfaAllDirty_uninst_mp4:
    !insertmacro ZCodeTryRestoreShellContextProgId "mp4" "WMP11.AssocFile.MP4" zfaAllDone_uninst_mp4 "uninst_mp4_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.mp4" ""
  zfaAllDone_uninst_mp4:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.m4v" ""
  IfErrors zfaAllDone_uninst_m4v
  StrCmp $R0 "" zfaAllDone_uninst_m4v
  StrCmp $R0 "${APP_ID}.Video" zfaAllDirty_uninst_m4v
  StrCmp $R0 "${PRODUCT_NAME} Video" zfaAllDirty_uninst_m4v
  Goto zfaAllDone_uninst_m4v
  zfaAllDirty_uninst_m4v:
    !insertmacro ZCodeTryRestoreShellContextProgId "m4v" "WMP11.AssocFile.MP4" zfaAllDone_uninst_m4v "uninst_m4v_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.m4v" ""
  zfaAllDone_uninst_m4v:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.mov" ""
  IfErrors zfaAllDone_uninst_mov
  StrCmp $R0 "" zfaAllDone_uninst_mov
  StrCmp $R0 "${APP_ID}.Video" zfaAllDirty_uninst_mov
  StrCmp $R0 "${PRODUCT_NAME} Video" zfaAllDirty_uninst_mov
  Goto zfaAllDone_uninst_mov
  zfaAllDirty_uninst_mov:
    !insertmacro ZCodeTryRestoreShellContextProgId "mov" "WMP11.AssocFile.MOV" zfaAllDone_uninst_mov "uninst_mov_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.mov" ""
  zfaAllDone_uninst_mov:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.webm" ""
  IfErrors zfaAllDone_uninst_webm
  StrCmp $R0 "" zfaAllDone_uninst_webm
  StrCmp $R0 "${APP_ID}.Video" zfaAllDirty_uninst_webm
  StrCmp $R0 "${PRODUCT_NAME} Video" zfaAllDirty_uninst_webm
  Goto zfaAllDone_uninst_webm
  zfaAllDirty_uninst_webm:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.webm" ""
  zfaAllDone_uninst_webm:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.txt" ""
  IfErrors zfaAllDone_uninst_txt
  StrCmp $R0 "" zfaAllDone_uninst_txt
  StrCmp $R0 "${APP_ID}.Text" zfaAllDirty_uninst_txt
  StrCmp $R0 "${PRODUCT_NAME} Text" zfaAllDirty_uninst_txt
  Goto zfaAllDone_uninst_txt
  zfaAllDirty_uninst_txt:
    !insertmacro ZCodeTryRestoreShellContextProgId "txt" "txtfile" zfaAllDone_uninst_txt "uninst_txt_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "txt" "txtfilelegacy" zfaAllDone_uninst_txt "uninst_txt_1"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.txt" ""
  zfaAllDone_uninst_txt:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.md" ""
  IfErrors zfaAllDone_uninst_md
  StrCmp $R0 "" zfaAllDone_uninst_md
  StrCmp $R0 "${APP_ID}.Text" zfaAllDirty_uninst_md
  StrCmp $R0 "${PRODUCT_NAME} Text" zfaAllDirty_uninst_md
  Goto zfaAllDone_uninst_md
  zfaAllDirty_uninst_md:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.md" ""
  zfaAllDone_uninst_md:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.json" ""
  IfErrors zfaAllDone_uninst_json
  StrCmp $R0 "" zfaAllDone_uninst_json
  StrCmp $R0 "${APP_ID}.Text" zfaAllDirty_uninst_json
  StrCmp $R0 "${PRODUCT_NAME} Text" zfaAllDirty_uninst_json
  Goto zfaAllDone_uninst_json
  zfaAllDirty_uninst_json:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.json" ""
  zfaAllDone_uninst_json:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.csv" ""
  IfErrors zfaAllDone_uninst_csv
  StrCmp $R0 "" zfaAllDone_uninst_csv
  StrCmp $R0 "${APP_ID}.Text" zfaAllDirty_uninst_csv
  StrCmp $R0 "${PRODUCT_NAME} Text" zfaAllDirty_uninst_csv
  Goto zfaAllDone_uninst_csv
  zfaAllDirty_uninst_csv:
    !insertmacro ZCodeTryRestoreShellContextProgId "csv" "Excel.CSV" zfaAllDone_uninst_csv "uninst_csv_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.csv" ""
  zfaAllDone_uninst_csv:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.log" ""
  IfErrors zfaAllDone_uninst_log
  StrCmp $R0 "" zfaAllDone_uninst_log
  StrCmp $R0 "${APP_ID}.Text" zfaAllDirty_uninst_log
  StrCmp $R0 "${PRODUCT_NAME} Text" zfaAllDirty_uninst_log
  Goto zfaAllDone_uninst_log
  zfaAllDirty_uninst_log:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.log" ""
  zfaAllDone_uninst_log:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.docx" ""
  IfErrors zfaAllDone_uninst_docx
  StrCmp $R0 "" zfaAllDone_uninst_docx
  StrCmp $R0 "${APP_ID}.Office" zfaAllDirty_uninst_docx
  StrCmp $R0 "${PRODUCT_NAME} Office" zfaAllDirty_uninst_docx
  Goto zfaAllDone_uninst_docx
  zfaAllDirty_uninst_docx:
    !insertmacro ZCodeTryRestoreShellContextProgId "docx" "Word.Document.12" zfaAllDone_uninst_docx "uninst_docx_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "docx" "WPS.Docx.6" zfaAllDone_uninst_docx "uninst_docx_1"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.docx" ""
  zfaAllDone_uninst_docx:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xlsx" ""
  IfErrors zfaAllDone_uninst_xlsx
  StrCmp $R0 "" zfaAllDone_uninst_xlsx
  StrCmp $R0 "${APP_ID}.Office" zfaAllDirty_uninst_xlsx
  StrCmp $R0 "${PRODUCT_NAME} Office" zfaAllDirty_uninst_xlsx
  Goto zfaAllDone_uninst_xlsx
  zfaAllDirty_uninst_xlsx:
    !insertmacro ZCodeTryRestoreShellContextProgId "xlsx" "Excel.Sheet.12" zfaAllDone_uninst_xlsx "uninst_xlsx_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "xlsx" "ET.Xlsx.6" zfaAllDone_uninst_xlsx "uninst_xlsx_1"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xlsx" ""
  zfaAllDone_uninst_xlsx:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xls" ""
  IfErrors zfaAllDone_uninst_xls
  StrCmp $R0 "" zfaAllDone_uninst_xls
  StrCmp $R0 "${APP_ID}.Office" zfaAllDirty_uninst_xls
  StrCmp $R0 "${PRODUCT_NAME} Office" zfaAllDirty_uninst_xls
  Goto zfaAllDone_uninst_xls
  zfaAllDirty_uninst_xls:
    !insertmacro ZCodeTryRestoreShellContextProgId "xls" "Excel.Sheet.8" zfaAllDone_uninst_xls "uninst_xls_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "xls" "ET.Xls.6" zfaAllDone_uninst_xls "uninst_xls_1"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xls" ""
  zfaAllDone_uninst_xls:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xlsm" ""
  IfErrors zfaAllDone_uninst_xlsm
  StrCmp $R0 "" zfaAllDone_uninst_xlsm
  StrCmp $R0 "${APP_ID}.Office" zfaAllDirty_uninst_xlsm
  StrCmp $R0 "${PRODUCT_NAME} Office" zfaAllDirty_uninst_xlsm
  Goto zfaAllDone_uninst_xlsm
  zfaAllDirty_uninst_xlsm:
    !insertmacro ZCodeTryRestoreShellContextProgId "xlsm" "Excel.SheetMacroEnabled.12" zfaAllDone_uninst_xlsm "uninst_xlsm_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "xlsm" "ET.Xlsm.6" zfaAllDone_uninst_xlsm "uninst_xlsm_1"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xlsm" ""
  zfaAllDone_uninst_xlsm:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.pptx" ""
  IfErrors zfaAllDone_uninst_pptx
  StrCmp $R0 "" zfaAllDone_uninst_pptx
  StrCmp $R0 "${APP_ID}.Office" zfaAllDirty_uninst_pptx
  StrCmp $R0 "${PRODUCT_NAME} Office" zfaAllDirty_uninst_pptx
  Goto zfaAllDone_uninst_pptx
  zfaAllDirty_uninst_pptx:
    !insertmacro ZCodeTryRestoreShellContextProgId "pptx" "PowerPoint.Show.12" zfaAllDone_uninst_pptx "uninst_pptx_0"
    !insertmacro ZCodeTryRestoreShellContextProgId "pptx" "WPP.PPTX.6" zfaAllDone_uninst_pptx "uninst_pptx_1"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.pptx" ""
  zfaAllDone_uninst_pptx:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.html" ""
  IfErrors zfaAllDone_uninst_html
  StrCmp $R0 "" zfaAllDone_uninst_html
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_uninst_html
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_uninst_html
  Goto zfaAllDone_uninst_html
  zfaAllDirty_uninst_html:
    !insertmacro ZCodeTryRestoreShellContextProgId "html" "htmlfile" zfaAllDone_uninst_html "uninst_html_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.html" ""
  zfaAllDone_uninst_html:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xml" ""
  IfErrors zfaAllDone_uninst_xml
  StrCmp $R0 "" zfaAllDone_uninst_xml
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_uninst_xml
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_uninst_xml
  Goto zfaAllDone_uninst_xml
  zfaAllDirty_uninst_xml:
    !insertmacro ZCodeTryRestoreShellContextProgId "xml" "xmlfile" zfaAllDone_uninst_xml "uninst_xml_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.xml" ""
  zfaAllDone_uninst_xml:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.yaml" ""
  IfErrors zfaAllDone_uninst_yaml
  StrCmp $R0 "" zfaAllDone_uninst_yaml
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_uninst_yaml
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_uninst_yaml
  Goto zfaAllDone_uninst_yaml
  zfaAllDirty_uninst_yaml:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.yaml" ""
  zfaAllDone_uninst_yaml:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.yml" ""
  IfErrors zfaAllDone_uninst_yml
  StrCmp $R0 "" zfaAllDone_uninst_yml
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_uninst_yml
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_uninst_yml
  Goto zfaAllDone_uninst_yml
  zfaAllDirty_uninst_yml:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.yml" ""
  zfaAllDone_uninst_yml:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.toml" ""
  IfErrors zfaAllDone_uninst_toml
  StrCmp $R0 "" zfaAllDone_uninst_toml
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_uninst_toml
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_uninst_toml
  Goto zfaAllDone_uninst_toml
  zfaAllDirty_uninst_toml:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.toml" ""
  zfaAllDone_uninst_toml:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.ini" ""
  IfErrors zfaAllDone_uninst_ini
  StrCmp $R0 "" zfaAllDone_uninst_ini
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_uninst_ini
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_uninst_ini
  Goto zfaAllDone_uninst_ini
  zfaAllDirty_uninst_ini:
    !insertmacro ZCodeTryRestoreShellContextProgId "ini" "inifile" zfaAllDone_uninst_ini "uninst_ini_0"
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.ini" ""
  zfaAllDone_uninst_ini:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.conf" ""
  IfErrors zfaAllDone_uninst_conf
  StrCmp $R0 "" zfaAllDone_uninst_conf
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_uninst_conf
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_uninst_conf
  Goto zfaAllDone_uninst_conf
  zfaAllDirty_uninst_conf:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.conf" ""
  zfaAllDone_uninst_conf:
  ClearErrors
  ReadRegStr $R0 SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.sql" ""
  IfErrors zfaAllDone_uninst_sql
  StrCmp $R0 "" zfaAllDone_uninst_sql
  StrCmp $R0 "${APP_ID}.Data" zfaAllDirty_uninst_sql
  StrCmp $R0 "${PRODUCT_NAME} Data" zfaAllDirty_uninst_sql
  Goto zfaAllDone_uninst_sql
  zfaAllDirty_uninst_sql:
    DeleteRegValue SHELL_CONTEXT "${ZCODE_FILE_ASSOC_CLASSES_ROOT}\.sql" ""
  zfaAllDone_uninst_sql:
!macroend

!macro ZCodeRegisterAttachmentFileAssociations
  !insertmacro ZCodeEnsureFileAssocProductName
  Push $R0
  Push $R2
  ; 1. 清理 HKCU 中旧版 ZCode/Zeno 写入的脏默认值，使 HKCR 透明回退到 HKLM。
  !insertmacro ZCodeRepairHkcuDirtyDefault "pdf" "PDF" "1" "inst_pdf"
  !insertmacro ZCodeRepairHkcuDirtyDefault "png" "Image" "1" "inst_png"
  !insertmacro ZCodeRepairHkcuDirtyDefault "jpg" "Image" "1" "inst_jpg"
  !insertmacro ZCodeRepairHkcuDirtyDefault "jpeg" "Image" "1" "inst_jpeg"
  !insertmacro ZCodeRepairHkcuDirtyDefault "gif" "Image" "1" "inst_gif"
  !insertmacro ZCodeRepairHkcuDirtyDefault "webp" "Image" "1" "inst_webp"
  !insertmacro ZCodeRepairHkcuDirtyDefault "svg" "Image" "1" "inst_svg"
  !insertmacro ZCodeRepairHkcuDirtyDefault "mp4" "Video" "1" "inst_mp4"
  !insertmacro ZCodeRepairHkcuDirtyDefault "m4v" "Video" "1" "inst_m4v"
  !insertmacro ZCodeRepairHkcuDirtyDefault "mov" "Video" "1" "inst_mov"
  !insertmacro ZCodeRepairHkcuDirtyDefault "webm" "Video" "1" "inst_webm"
  !insertmacro ZCodeRepairHkcuDirtyDefault "txt" "Text" "1" "inst_txt"
  !insertmacro ZCodeRepairHkcuDirtyDefault "md" "Text" "1" "inst_md"
  !insertmacro ZCodeRepairHkcuDirtyDefault "json" "Text" "1" "inst_json"
  !insertmacro ZCodeRepairHkcuDirtyDefault "csv" "Text" "1" "inst_csv"
  !insertmacro ZCodeRepairHkcuDirtyDefault "log" "Text" "1" "inst_log"
  !insertmacro ZCodeRepairHkcuDirtyDefault "docx" "Office" "1" "inst_docx"
  !insertmacro ZCodeRepairHkcuDirtyDefault "xlsx" "Office" "1" "inst_xlsx"
  !insertmacro ZCodeRepairHkcuDirtyDefault "xls" "Office" "1" "inst_xls"
  !insertmacro ZCodeRepairHkcuDirtyDefault "xlsm" "Office" "1" "inst_xlsm"
  !insertmacro ZCodeRepairHkcuDirtyDefault "pptx" "Office" "1" "inst_pptx"
  !insertmacro ZCodeRepairHkcuDirtyDefault "html" "Data" "1" "inst_html"
  !insertmacro ZCodeRepairHkcuDirtyDefault "xml" "Data" "1" "inst_xml"
  !insertmacro ZCodeRepairHkcuDirtyDefault "yaml" "Data" "1" "inst_yaml"
  !insertmacro ZCodeRepairHkcuDirtyDefault "yml" "Data" "1" "inst_yml"
  !insertmacro ZCodeRepairHkcuDirtyDefault "toml" "Data" "1" "inst_toml"
  !insertmacro ZCodeRepairHkcuDirtyDefault "ini" "Data" "1" "inst_ini"
  !insertmacro ZCodeRepairHkcuDirtyDefault "conf" "Data" "1" "inst_conf"
  !insertmacro ZCodeRepairHkcuDirtyDefault "sql" "Data" "1" "inst_sql"
  ; 2. 仅全用户安装（HKLM）时修复 HKLM 中的脏默认值：存在原系统/Office ProgID 则恢复，否则删除。
  !ifdef ZCODE_FILE_ASSOC_SIMULATE_ALL_USERS
    !insertmacro ZCodeRepairAllUsersInstallDirtyDefaults
  !else
    !ifdef FOLDERID_UserProgramFiles
      ${if} $installMode == "all"
        !insertmacro ZCodeRepairAllUsersInstallDirtyDefaults
      ${endIf}
    !endif
  !endif
  ; 3. 注册当前应用隔离的 ProgID 与 OpenWithProgids 备选打开方式（不写 .<ext> 默认值）。
  !insertmacro ZCodeRegisterAttachmentProgId "PDF"
  !insertmacro ZCodeRegisterAttachmentProgId "Image"
  !insertmacro ZCodeRegisterAttachmentProgId "Video"
  !insertmacro ZCodeRegisterAttachmentProgId "Text"
  !insertmacro ZCodeRegisterAttachmentProgId "Office"
  !insertmacro ZCodeRegisterAttachmentProgId "Data"
  !insertmacro ZCodeRegisterAttachmentExtension "pdf" "PDF"
  !insertmacro ZCodeRegisterAttachmentExtension "png" "Image"
  !insertmacro ZCodeRegisterAttachmentExtension "jpg" "Image"
  !insertmacro ZCodeRegisterAttachmentExtension "jpeg" "Image"
  !insertmacro ZCodeRegisterAttachmentExtension "gif" "Image"
  !insertmacro ZCodeRegisterAttachmentExtension "webp" "Image"
  !insertmacro ZCodeRegisterAttachmentExtension "svg" "Image"
  !insertmacro ZCodeRegisterAttachmentExtension "mp4" "Video"
  !insertmacro ZCodeRegisterAttachmentExtension "m4v" "Video"
  !insertmacro ZCodeRegisterAttachmentExtension "mov" "Video"
  !insertmacro ZCodeRegisterAttachmentExtension "webm" "Video"
  !insertmacro ZCodeRegisterAttachmentExtension "txt" "Text"
  !insertmacro ZCodeRegisterAttachmentExtension "md" "Text"
  !insertmacro ZCodeRegisterAttachmentExtension "json" "Text"
  !insertmacro ZCodeRegisterAttachmentExtension "csv" "Text"
  !insertmacro ZCodeRegisterAttachmentExtension "log" "Text"
  !insertmacro ZCodeRegisterAttachmentExtension "docx" "Office"
  !insertmacro ZCodeRegisterAttachmentExtension "xlsx" "Office"
  !insertmacro ZCodeRegisterAttachmentExtension "xls" "Office"
  !insertmacro ZCodeRegisterAttachmentExtension "xlsm" "Office"
  !insertmacro ZCodeRegisterAttachmentExtension "pptx" "Office"
  !insertmacro ZCodeRegisterAttachmentExtension "html" "Data"
  !insertmacro ZCodeRegisterAttachmentExtension "xml" "Data"
  !insertmacro ZCodeRegisterAttachmentExtension "yaml" "Data"
  !insertmacro ZCodeRegisterAttachmentExtension "yml" "Data"
  !insertmacro ZCodeRegisterAttachmentExtension "toml" "Data"
  !insertmacro ZCodeRegisterAttachmentExtension "ini" "Data"
  !insertmacro ZCodeRegisterAttachmentExtension "conf" "Data"
  !insertmacro ZCodeRegisterAttachmentExtension "sql" "Data"
  Pop $R2
  Pop $R0
  !insertmacro ZCodeNotifyFileAssociationsChanged
!macroend

!macro ZCodeUnregisterAttachmentFileAssociations
  !insertmacro ZCodeEnsureFileAssocProductName
  Push $R0
  Push $R2
  ; 1. 仅移除当前应用的 OpenWithProgids 值与 ProgID 键，保留其他应用与第三方默认关联。
  !insertmacro ZCodeUnregisterAttachmentExtension "pdf" "PDF"
  !insertmacro ZCodeUnregisterAttachmentExtension "png" "Image"
  !insertmacro ZCodeUnregisterAttachmentExtension "jpg" "Image"
  !insertmacro ZCodeUnregisterAttachmentExtension "jpeg" "Image"
  !insertmacro ZCodeUnregisterAttachmentExtension "gif" "Image"
  !insertmacro ZCodeUnregisterAttachmentExtension "webp" "Image"
  !insertmacro ZCodeUnregisterAttachmentExtension "svg" "Image"
  !insertmacro ZCodeUnregisterAttachmentExtension "mp4" "Video"
  !insertmacro ZCodeUnregisterAttachmentExtension "m4v" "Video"
  !insertmacro ZCodeUnregisterAttachmentExtension "mov" "Video"
  !insertmacro ZCodeUnregisterAttachmentExtension "webm" "Video"
  !insertmacro ZCodeUnregisterAttachmentExtension "txt" "Text"
  !insertmacro ZCodeUnregisterAttachmentExtension "md" "Text"
  !insertmacro ZCodeUnregisterAttachmentExtension "json" "Text"
  !insertmacro ZCodeUnregisterAttachmentExtension "csv" "Text"
  !insertmacro ZCodeUnregisterAttachmentExtension "log" "Text"
  !insertmacro ZCodeUnregisterAttachmentExtension "docx" "Office"
  !insertmacro ZCodeUnregisterAttachmentExtension "xlsx" "Office"
  !insertmacro ZCodeUnregisterAttachmentExtension "xls" "Office"
  !insertmacro ZCodeUnregisterAttachmentExtension "xlsm" "Office"
  !insertmacro ZCodeUnregisterAttachmentExtension "pptx" "Office"
  !insertmacro ZCodeUnregisterAttachmentExtension "html" "Data"
  !insertmacro ZCodeUnregisterAttachmentExtension "xml" "Data"
  !insertmacro ZCodeUnregisterAttachmentExtension "yaml" "Data"
  !insertmacro ZCodeUnregisterAttachmentExtension "yml" "Data"
  !insertmacro ZCodeUnregisterAttachmentExtension "toml" "Data"
  !insertmacro ZCodeUnregisterAttachmentExtension "ini" "Data"
  !insertmacro ZCodeUnregisterAttachmentExtension "conf" "Data"
  !insertmacro ZCodeUnregisterAttachmentExtension "sql" "Data"
  !insertmacro ZCodeUnregisterAttachmentProgId "PDF"
  !insertmacro ZCodeUnregisterAttachmentProgId "Image"
  !insertmacro ZCodeUnregisterAttachmentProgId "Video"
  !insertmacro ZCodeUnregisterAttachmentProgId "Text"
  !insertmacro ZCodeUnregisterAttachmentProgId "Office"
  !insertmacro ZCodeUnregisterAttachmentProgId "Data"
  ; 2. 若默认值仍指向当前应用，卸载时一并清理恢复，避免留下悬空 ProgID。
  !insertmacro ZCodeRepairHkcuDirtyDefault "pdf" "PDF" "0" "uninst_pdf"
  !insertmacro ZCodeRepairHkcuDirtyDefault "png" "Image" "0" "uninst_png"
  !insertmacro ZCodeRepairHkcuDirtyDefault "jpg" "Image" "0" "uninst_jpg"
  !insertmacro ZCodeRepairHkcuDirtyDefault "jpeg" "Image" "0" "uninst_jpeg"
  !insertmacro ZCodeRepairHkcuDirtyDefault "gif" "Image" "0" "uninst_gif"
  !insertmacro ZCodeRepairHkcuDirtyDefault "webp" "Image" "0" "uninst_webp"
  !insertmacro ZCodeRepairHkcuDirtyDefault "svg" "Image" "0" "uninst_svg"
  !insertmacro ZCodeRepairHkcuDirtyDefault "mp4" "Video" "0" "uninst_mp4"
  !insertmacro ZCodeRepairHkcuDirtyDefault "m4v" "Video" "0" "uninst_m4v"
  !insertmacro ZCodeRepairHkcuDirtyDefault "mov" "Video" "0" "uninst_mov"
  !insertmacro ZCodeRepairHkcuDirtyDefault "webm" "Video" "0" "uninst_webm"
  !insertmacro ZCodeRepairHkcuDirtyDefault "txt" "Text" "0" "uninst_txt"
  !insertmacro ZCodeRepairHkcuDirtyDefault "md" "Text" "0" "uninst_md"
  !insertmacro ZCodeRepairHkcuDirtyDefault "json" "Text" "0" "uninst_json"
  !insertmacro ZCodeRepairHkcuDirtyDefault "csv" "Text" "0" "uninst_csv"
  !insertmacro ZCodeRepairHkcuDirtyDefault "log" "Text" "0" "uninst_log"
  !insertmacro ZCodeRepairHkcuDirtyDefault "docx" "Office" "0" "uninst_docx"
  !insertmacro ZCodeRepairHkcuDirtyDefault "xlsx" "Office" "0" "uninst_xlsx"
  !insertmacro ZCodeRepairHkcuDirtyDefault "xls" "Office" "0" "uninst_xls"
  !insertmacro ZCodeRepairHkcuDirtyDefault "xlsm" "Office" "0" "uninst_xlsm"
  !insertmacro ZCodeRepairHkcuDirtyDefault "pptx" "Office" "0" "uninst_pptx"
  !insertmacro ZCodeRepairHkcuDirtyDefault "html" "Data" "0" "uninst_html"
  !insertmacro ZCodeRepairHkcuDirtyDefault "xml" "Data" "0" "uninst_xml"
  !insertmacro ZCodeRepairHkcuDirtyDefault "yaml" "Data" "0" "uninst_yaml"
  !insertmacro ZCodeRepairHkcuDirtyDefault "yml" "Data" "0" "uninst_yml"
  !insertmacro ZCodeRepairHkcuDirtyDefault "toml" "Data" "0" "uninst_toml"
  !insertmacro ZCodeRepairHkcuDirtyDefault "ini" "Data" "0" "uninst_ini"
  !insertmacro ZCodeRepairHkcuDirtyDefault "conf" "Data" "0" "uninst_conf"
  !insertmacro ZCodeRepairHkcuDirtyDefault "sql" "Data" "0" "uninst_sql"
  !ifdef ZCODE_FILE_ASSOC_SIMULATE_ALL_USERS
    !insertmacro ZCodeRepairAllUsersUninstallDirtyDefaults
  !else
    !ifdef FOLDERID_UserProgramFiles
      ${if} $installMode == "all"
        !insertmacro ZCodeRepairAllUsersUninstallDirtyDefaults
      ${endIf}
    !endif
  !endif
  Pop $R2
  Pop $R0
  !insertmacro ZCodeNotifyFileAssociationsChanged
!macroend
