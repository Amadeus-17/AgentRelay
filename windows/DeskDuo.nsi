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
  System::Call 'kernel32::GetCurrentPackageFullName(*i 0, p 0) i.r0'
  IntCmp $0 15700 unpackaged_install
  MessageBox MB_OK|MB_ICONSTOP "当前安装进程继承了 MSIX 应用身份，文件写入可能被虚拟化。请在资源管理器中重新打开此安装器。" /SD IDOK
  SetErrorLevel 2
  Abort
unpackaged_install:
  Call SelectGatewayProfile
FunctionEnd

Function un.onInit
  System::Call 'kernel32::GetCurrentPackageFullName(*i 0, p 0) i.r0'
  IntCmp $0 15700 unpackaged_uninstall
  MessageBox MB_OK|MB_ICONSTOP "请从 Windows 设置或资源管理器执行卸载，避免 MSIX 文件虚拟化。" /SD IDOK
  SetErrorLevel 2
  Abort
unpackaged_uninstall:
FunctionEnd

!macro RequireClosedProgram FILEPATH
  ${If} ${FileExists} "${FILEPATH}"
    System::Call 'kernel32::CreateFileW(w "${FILEPATH}", i 0x40000000, i 0, p 0, i 3, i 0x80, p 0) p.r0'
    ${If} $0 == -1
      MessageBox MB_OK|MB_ICONSTOP "AgentRelay 或 Antigravity 桥仍在使用安装目录。请先在托盘关闭 Antigravity 连接、停止网关并退出托盘，再重试。" /SD IDOK
      SetErrorLevel 2
      Abort
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r0)'
  ${EndIf}
!macroend

Section "AgentRelay"
  Call ValidateGatewayProfile
  !insertmacro RequireClosedProgram "$INSTDIR\DeskDuo.exe"
  !insertmacro RequireClosedProgram "$INSTDIR\WebView2Loader.dll"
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
  !insertmacro RequireClosedProgram "$INSTDIR\runtime\node.exe"
  SetOutPath "$INSTDIR\runtime"
  ClearErrors
  CopyFiles /SILENT "$PLUGINSDIR\agentrelay-runtime\node.exe" "$INSTDIR\runtime"
  IfErrors 0 runtime_ready
  SetErrorLevel 2
  Abort
runtime_ready:
  SetOutPath "$INSTDIR"
  ClearErrors
  File /r /x node.exe "$%DESKDUO_WINDOWS_STAGE%\*.*"
  IfErrors 0 +4
  MessageBox MB_OK|MB_ICONSTOP "安装文件写入失败。原配对数据仍保留，请关闭占用程序后重新运行安装器。" /SD IDOK
  SetErrorLevel 2
  Abort
  ; Upgrades overlay the previous build. Retire only the compiled gateway
  ; modules shipped before 0.7.8, leaving data and external services alone.
  Delete "$INSTDIR\gateway\dist-server\server\cli\tunnel-supervisor.js"
  Delete "$INSTDIR\gateway\dist-server\server\cli\tunnel-supervisor.js.map"
  Delete "$INSTDIR\gateway\dist-server\server\tunnel-supervisor.js"
  Delete "$INSTDIR\gateway\dist-server\server\tunnel-supervisor.js.map"
  Delete "$INSTDIR\gateway\dist-server\server\tunnel-metrics-state.js"
  Delete "$INSTDIR\gateway\dist-server\server\tunnel-metrics-state.js.map"
  ClearErrors
  Call SaveGatewayProfile
  WriteRegStr HKCU "Software\AgentRelay" "UpdateDirectory" "$LOCALAPPDATA\AgentRelay\Updates"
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
  !insertmacro RequireClosedProgram "$INSTDIR\DeskDuo.exe"
  !insertmacro RequireClosedProgram "$INSTDIR\WebView2Loader.dll"
  IfFileExists "$INSTDIR\tools\antigravity\windows-setup.ps1" 0 antigravity_cleanup_done
  nsExec::Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\tools\antigravity\windows-setup.ps1" -Global -Action Disable'
  Pop $0
  StrCmp $0 "0" antigravity_cleanup_done
  MessageBox MB_OK|MB_ICONSTOP "Antigravity 连接尚未清理。请在 AgentRelay 托盘关闭连接并重试卸载。" /SD IDOK
  SetErrorLevel 2
  Abort
antigravity_cleanup_done:
  !insertmacro RequireClosedProgram "$INSTDIR\runtime\node.exe"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "AgentRelay"
  DeleteRegValue HKCU "Software\AgentRelay" "AutoStart"
  DeleteRegValue HKCU "Software\AgentRelay" "UpdateDirectory"
  DeleteRegKey /ifempty HKCU "Software\AgentRelay"
  !insertmacro RemoveAgentRelayShortcuts "$SMPROGRAMS"
  Delete "$INSTDIR\DeskDuo.exe"
  Delete "$INSTDIR\Microsoft.Web.WebView2.Core.dll"
  Delete "$INSTDIR\Microsoft.Web.WebView2.WinForms.dll"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\WebView2-LICENSE.txt"
  Delete "$INSTDIR\WebView2-NOTICE.txt"
  Delete "$INSTDIR\DESKTOP-UI-AGPL-3.0-LICENSE.txt"
  Delete "$INSTDIR\UPSTREAM-ATTRIBUTION.md"
  Delete "$INSTDIR\DESKTOP-UI-THIRD-PARTY-NOTICES.md"
  Delete "$INSTDIR\NOTOSANSSC-OFL-LICENSE.txt"
  Delete "$INSTDIR\managed-gateway.mjs"
  Delete "$INSTDIR\gateway-data.ini"
  ; Only program files are removed. The selected gateway profile and Claude's
  ; own history/login remain outside the installation and are preserved.
  Delete "$INSTDIR\tools\antigravity\windows-setup.ps1"
  Delete "$INSTDIR\tools\antigravity\bridge.mjs"
  Delete "$INSTDIR\tools\antigravity\catalog.mjs"
  Delete "$INSTDIR\tools\antigravity\native-metadata.mjs"
  Delete "$INSTDIR\tools\antigravity\conversation-service.mjs"
  Delete "$INSTDIR\tools\antigravity\desktop-controls.mjs"
  Delete "$INSTDIR\tools\antigravity\native-interactions.mjs"
  Delete "$INSTDIR\tools\antigravity\native-models.mjs"
  Delete "$INSTDIR\tools\antigravity\native-queue.mjs"
  Delete "$INSTDIR\tools\antigravity\loopback-fetch.mjs"
  Delete "$INSTDIR\tools\antigravity\bridge-lock.mjs"
  Delete "$INSTDIR\tools\antigravity\MULTIGRAVITY-LICENSE.txt"
  Delete "$INSTDIR\tools\antigravity\README.md"
  Delete "$INSTDIR\tools\windows\AgentRelayUpdate.ps1"
  Delete "$INSTDIR\tools\windows\CodexDesktop.ps1"
  Delete "$INSTDIR\tools\windows\CodexDesktopTasks.mjs"
  Delete "$INSTDIR\tools\windows\RelayCheck.mjs"
  Delete "$INSTDIR\tools\windows\Protect-GatewayData.ps1"
  Delete "$INSTDIR\tools\claude\configure.mjs"
  Delete "$INSTDIR\tools\claude\check-wsl.mjs"
  Delete "$INSTDIR\tools\claude\desktop-presence.mjs"
  Delete "$INSTDIR\tools\claude\desktop-control.mjs"
  Delete "$INSTDIR\tools\claude\desktop-control-hook.py"
  Delete "$INSTDIR\tools\claude\desktop-loopback-peer.py"
  Delete "$INSTDIR\tools\claude\README.md"
  RMDir "$INSTDIR\tools\antigravity"
  RMDir "$INSTDIR\tools\windows"
  RMDir "$INSTDIR\tools\claude"
  RMDir "$INSTDIR\tools"
  RMDir /r "$INSTDIR\gateway\dist"
  RMDir /r "$INSTDIR\gateway\dist-server"
  RMDir /r "$INSTDIR\gateway\node_modules"
  Delete "$INSTDIR\gateway\scripts\prepare-terminal.mjs"
  Delete "$INSTDIR\gateway\scripts\rotating-log.mjs"
  Delete "$INSTDIR\gateway\scripts\terminal-job-windows.ps1"
  RMDir "$INSTDIR\gateway\scripts"
  Delete "$INSTDIR\gateway\package.json"
  Delete "$INSTDIR\gateway\package-lock.json"
  Delete "$INSTDIR\gateway\LICENSE"
  Delete "$INSTDIR\gateway\THIRD_PARTY_NOTICES.md"
  ; Keep any data/ profile a source installation used inside the gateway tree.
  RMDir "$INSTDIR\gateway"
  RMDir /r "$INSTDIR\runtime"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\DeskDuo"
SectionEnd
