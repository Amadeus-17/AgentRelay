Unicode true
Name "AgentRelay"
OutFile "$%DESKDUO_WINDOWS_OUT%"
InstallDir "$LOCALAPPDATA\Programs\DeskDuo"
InstallDirRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskDuo" "InstallLocation"
RequestExecutionLevel user
SetCompressor /SOLID lzma
VIProductVersion "${DESKDUO_VERSION}.0"
VIAddVersionKey "ProductName" "AgentRelay"
VIAddVersionKey "FileDescription" "AgentRelay · 接力 Windows 安装程序"
VIAddVersionKey "FileVersion" "${DESKDUO_VERSION}"
VIAddVersionKey "ProductVersion" "${DESKDUO_VERSION}"
VIAddVersionKey "LegalCopyright" "AgentRelay"

!include "MUI2.nsh"
!include /CHARSET=UTF8 "gateway-profile.nsh"
!include /CHARSET=UTF8 "brand-shortcuts.nsh"
!define MUI_ABORTWARNING
!define MUI_ICON "${__FILEDIR__}\..\docs\brand\agentrelay.ico"
!define MUI_UNICON "${__FILEDIR__}\..\docs\brand\agentrelay.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\DeskDuo.exe"
!define MUI_FINISHPAGE_RUN_TEXT "打开 AgentRelay 托盘程序"
!insertmacro MUI_PAGE_WELCOME
!define MUI_DIRECTORYPAGE_VARIABLE $ProfileDir
!define MUI_DIRECTORYPAGE_TEXT_TOP "从 Start-DeskDuo.cmd 切换时，请沿用原网关的数据目录。现有管理密码和已配对手机会继续使用。"
!define MUI_DIRECTORYPAGE_TEXT_DESTINATION "网关数据目录"
!define MUI_PAGE_HEADER_TEXT "选择网关数据目录"
!define MUI_PAGE_HEADER_SUBTEXT "已有网关使用原目录，新安装可接受默认值。"
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE ValidateGatewayProfile
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  Call SelectGatewayProfile
FunctionEnd

Section "AgentRelay"
  Call ValidateGatewayProfile
  SetShellVarContext current
  ; An enabled Antigravity Sidecar can keep the shared Node executable open.
  ; Leave byte-identical runtimes in place during an AgentRelay-only update.
  InitPluginsDir
  SetOutPath "$PLUGINSDIR\agentrelay-runtime"
  File "$%DESKDUO_WINDOWS_STAGE%\runtime\node.exe"
  IfFileExists "$INSTDIR\runtime\node.exe" 0 replace_runtime
  nsExec::Exec '"$SYSDIR\fc.exe" /b "$INSTDIR\runtime\node.exe" "$PLUGINSDIR\agentrelay-runtime\node.exe"'
  Pop $0
  StrCmp $0 "0" runtime_ready
replace_runtime:
  SetOutPath "$INSTDIR\runtime"
  ClearErrors
  CopyFiles /SILENT "$PLUGINSDIR\agentrelay-runtime\node.exe" "$INSTDIR\runtime"
  IfErrors 0 runtime_ready
  SetErrorLevel 2
  Abort
runtime_ready:
  SetOutPath "$INSTDIR"
  File /r /x node.exe "$%DESKDUO_WINDOWS_STAGE%\*.*"
  Call SaveGatewayProfile
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  !insertmacro InstallAgentRelayShortcut "$SMPROGRAMS" "$INSTDIR\DeskDuo.exe"
  ClearErrors
  ReadRegDWORD $0 HKCU "Software\AgentRelay" "AutoStart"
  IfErrors 0 relay_autostart_preference
  StrCpy $0 1
  WriteRegDWORD HKCU "Software\AgentRelay" "AutoStart" 1
relay_autostart_preference:
  StrCmp $0 "1" relay_autostart_enable
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "AgentRelay"
  Goto relay_autostart_done
relay_autostart_enable:
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "AgentRelay" '"$INSTDIR\DeskDuo.exe" --login-start'
relay_autostart_done:
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskDuo" "DisplayName" "AgentRelay · 接力"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskDuo" "DisplayIcon" "$INSTDIR\DeskDuo.exe,0"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskDuo" "DisplayVersion" "${DESKDUO_VERSION}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskDuo" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskDuo" "InstallLocation" "$INSTDIR"
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskDuo" "NoModify" 1
  WriteRegDWORD HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskDuo" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "AgentRelay"
  DeleteRegValue HKCU "Software\AgentRelay" "AutoStart"
  DeleteRegKey /ifempty HKCU "Software\AgentRelay"
  !insertmacro RemoveAgentRelayShortcuts "$SMPROGRAMS"
  Delete "$INSTDIR\DeskDuo.exe"
  Delete "$INSTDIR\managed-gateway.mjs"
  Delete "$INSTDIR\gateway-data.ini"
  RMDir /r "$INSTDIR\gateway"
  RMDir /r "$INSTDIR\runtime"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskDuo"
SectionEnd
