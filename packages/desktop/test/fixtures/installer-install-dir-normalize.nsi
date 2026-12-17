Unicode true
Name "Zeno install dir normalize smoke"
OutFile "${OUTPUT_FILE}"
InstallDir "$TEMP\zeno-normalize-fixture"
RequestExecutionLevel user
SilentInstall silent

!addincludedir "${NSIS_INCLUDE_DIR}"
!addincludedir "${ELECTRON_BUILDER_NSIS_INCLUDE_DIR}"
!addplugindir /x86-unicode "${NSIS_PLUGIN_DIR}"

!include "LogicLib.nsh"
!include "MUI2.nsh"

!define APP_DESCRIPTION "Zeno install dir normalize smoke"
!define APP_FILENAME "Zeno"
!define APP_EXECUTABLE_FILENAME "Zeno.exe"
!define APP_ID "dev.zeno.installer-normalize-smoke"
!define UNINSTALL_REGISTRY_KEY "Software\\ZenoInstallerNormalizeSmoke\\{7C2A992D-72BB-4F8C-8DF0-0EA8A7B1F1C3}"
!define ZCODE_INSTALLER_PROCESS_HELPER "${FIXTURE_EXE}"
!define isUpdated `1 == 0`

Var appExe
Var launchLink
Var newStartMenuLink
Var newDesktopLink
Var keepShortcuts

!include "${ZCODE_INSTALLER_NSH}"
!define UNINSTALL_FILENAME "uninstaller.exe"
!insertmacro customHeader
!insertmacro customPageAfterChangeDir

Function .onInit
  !insertmacro preInit
FunctionEnd

Section
  StrCpy $appExe "$INSTDIR\Zeno.exe"
  !insertmacro customInit
  !insertmacro customInstallSectionStarted
  !insertmacro customInstallCleanupStarted
  !insertmacro customInstallCleanupCompleted
  !insertmacro customInstallExtractStarted
  !insertmacro customInstallExtractCompleted
  !insertmacro customInstallShortcutsStarted
  !insertmacro customInstallShortcutsCompleted
  StrCpy $launchLink "$appExe"
  StrCpy $keepShortcuts "false"
  !insertmacro customInstall

  ReadEnvStr $INSTDIR "ZENO_NORMALIZE_INPUT"
  !insertmacro ZCodeNormalizeInstallDir
  StrCpy $0 $INSTDIR
  ReadEnvStr $1 "ZENO_NORMALIZE_OUTPUT"
  FileOpen $2 "$1" w
  FileWrite $2 "$0"
  FileClose $2
  DeleteRegKey HKCU "Software\\ZenoInstallerNormalizeSmoke"
SectionEnd
