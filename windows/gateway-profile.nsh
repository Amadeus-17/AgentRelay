!include LogicLib.nsh

Var ProfileDir
!define DeskDuoDefaultProfile "$LOCALAPPDATA\DeskDuo\GatewayData"
!define DeskDuoProfileFile "$INSTDIR\gateway-data.ini"

Function SelectGatewayProfile
  ReadINIStr $ProfileDir "${DeskDuoProfileFile}" "Gateway" "DataDir"
  ${If} $ProfileDir != ""
    Return
  ${EndIf}
  StrCpy $ProfileDir "${DeskDuoDefaultProfile}"
  GetFullPathName $0 "$EXEDIR\..\gateway\data"
  ${If} ${FileExists} "$EXEDIR\..\Start-DeskDuo.cmd"
  ${AndIf} ${FileExists} "$0\auth.json"
    StrCpy $ProfileDir $0
  ${EndIf}
FunctionEnd

Function ValidateGatewayProfile
  GetFullPathName $ProfileDir "$ProfileDir"
  ${If} ${FileExists} "$ProfileDir\auth.json"
    ${If} ${FileExists} "$ProfileDir\session-secret"
      Return
    ${EndIf}
  ${ElseIf} $ProfileDir == "${DeskDuoDefaultProfile}"
    ReadINIStr $0 "${DeskDuoProfileFile}" "Gateway" "Existing"
    ReadINIStr $1 "${DeskDuoProfileFile}" "Gateway" "DataDir"
    ${If} $0 != "1"
    ${OrIf} $1 != $ProfileDir
      Return
    ${EndIf}
  ${EndIf}
  MessageBox MB_OK|MB_ICONEXCLAMATION "请选原网关的数据目录，其中应有 auth.json 和 session-secret。首次安装可以使用默认目录。" /SD IDOK
  Abort
FunctionEnd

Function SaveGatewayProfile
  ClearErrors
  FileOpen $0 "${DeskDuoProfileFile}.tmp" w
  IfErrors failed
  FileWriteUTF16LE /BOM $0 "[Gateway]$\r$\nDataDir=$ProfileDir$\r$\n"
  ${If} ${FileExists} "$ProfileDir\auth.json"
    FileWriteUTF16LE $0 "Existing=1$\r$\n"
  ${EndIf}
  FileClose $0
  IfErrors failed
  System::Call 'kernel32::MoveFileExW(w "${DeskDuoProfileFile}.tmp", w "${DeskDuoProfileFile}", i 9) i.r1'
  IntCmp $1 0 failed
  Return
  failed:
    Delete "${DeskDuoProfileFile}.tmp"
    Abort "无法保存网关数据目录。请检查安装目录的写入权限并重试。"
FunctionEnd
