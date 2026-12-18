Unicode true
Name "AgentRelay shortcut test"
OutFile "${TEST_EXE}"
InstallDir "$EXEDIR\upgrade sandbox"
RequestExecutionLevel user
!include /CHARSET=UTF8 "${__FILEDIR__}\..\brand-shortcuts.nsh"

Section
  SetOutPath "$INSTDIR"
  CreateDirectory "$INSTDIR\start menu fixture"
  FileOpen $0 "$INSTDIR\DeskDuo.exe" w
  IfErrors failed
  FileClose $0
  CreateShortcut "$INSTDIR\start menu fixture\双窗 DeskDuo.lnk" "$INSTDIR\DeskDuo.exe"
  CreateShortcut "$INSTDIR\start menu fixture\Unrelated.lnk" "$INSTDIR\DeskDuo.exe"
  IfFileExists "$INSTDIR\start menu fixture\双窗 DeskDuo.lnk" 0 failed

  !insertmacro InstallAgentRelayShortcut "$INSTDIR\start menu fixture" "$INSTDIR\DeskDuo.exe"
  !insertmacro InstallAgentRelayShortcut "$INSTDIR\start menu fixture" "$INSTDIR\DeskDuo.exe"
  IfFileExists "$INSTDIR\start menu fixture\双窗 DeskDuo.lnk" failed 0
  IfFileExists "$INSTDIR\start menu fixture\AgentRelay · 接力.lnk" 0 failed
  IfFileExists "$INSTDIR\start menu fixture\Unrelated.lnk" 0 failed

  !insertmacro RemoveAgentRelayShortcuts "$INSTDIR\start menu fixture"
  IfFileExists "$INSTDIR\start menu fixture\AgentRelay · 接力.lnk" failed 0
  IfFileExists "$INSTDIR\start menu fixture\Unrelated.lnk" 0 failed
  Return

  failed:
    SetErrorLevel 1
    Quit
SectionEnd
