Unicode true
RequestExecutionLevel user
SilentInstall silent
Name "DeskDuo profile handoff test"
OutFile "${TEST_EXE}"
!include /CHARSET=UTF8 "..\gateway-profile.nsh"

Section
  Call SelectGatewayProfile
  Call ValidateGatewayProfile
  Call SaveGatewayProfile
SectionEnd
