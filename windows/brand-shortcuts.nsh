!include LogicLib.nsh

!macro InstallAgentRelayShortcut Folder Target
  ClearErrors
  CreateShortcut "${Folder}\AgentRelay · 接力.lnk" "${Target}"
  ${If} ${Errors}
    Abort "无法创建 AgentRelay 的开始菜单快捷方式。"
  ${EndIf}
  Delete "${Folder}\双窗 DeskDuo.lnk"
!macroend

!macro RemoveAgentRelayShortcuts Folder
  Delete "${Folder}\AgentRelay · 接力.lnk"
  Delete "${Folder}\双窗 DeskDuo.lnk"
!macroend
