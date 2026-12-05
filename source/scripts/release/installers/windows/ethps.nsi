; ETHPS installer for Windows, built by scripts/release/installers/build.sh with NSIS.
; Installs for this user only (no admin rights): ETHPS.exe and the release folder in
; %LOCALAPPDATA%\Programs\ETHPS, a Start Menu and desktop icon, and an entry in Apps & Features.
; Setup itself (Node.js, packages, settings) runs when ETHPS.exe starts, as from the zip.
Unicode true
!include "MUI2.nsh"

; VERSION, STAGE (folder with ETHPS.exe, ETHPS\ and ethps.ico) and OUT come from build.sh.
Name "ETHPS"
OutFile "${OUT}"
RequestExecutionLevel user
InstallDir "$LOCALAPPDATA\Programs\ETHPS"
SetCompressor /SOLID lzma
BrandingText "ETHPS ${VERSION}"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "ETHPS"
VIAddVersionKey "FileDescription" "ETHPS installer"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "CompanyName" "ETHPS"
VIAddVersionKey "LegalCopyright" "ETHPS"

!define UNINST "Software\Microsoft\Windows\CurrentVersion\Uninstall\ETHPS"
!define MUI_ICON "${STAGE}\ethps.ico"
!define MUI_UNICON "${STAGE}\ethps.ico"
!define MUI_FINISHPAGE_RUN "$INSTDIR\ETHPS.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Start ETHPS (finishes setup in your browser)"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"

Section "ETHPS"
  SetOutPath "$INSTDIR"
  RMDir /r "$INSTDIR\ETHPS" ; an older version's files
  File "${STAGE}\ETHPS.exe"
  File "${STAGE}\ethps.ico"
  File /r "${STAGE}\ETHPS"
  ; The same names setup uses for its icons, so there is one ETHPS icon, not two.
  CreateShortcut "$SMPROGRAMS\ETHPS.lnk" "$INSTDIR\ETHPS.exe" "" "$INSTDIR\ethps.ico"
  CreateShortcut "$DESKTOP\ETHPS.lnk" "$INSTDIR\ETHPS.exe" "" "$INSTDIR\ethps.ico"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKCU "${UNINST}" "DisplayName" "ETHPS"
  WriteRegStr HKCU "${UNINST}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNINST}" "Publisher" "ETHPS"
  WriteRegStr HKCU "${UNINST}" "DisplayIcon" "$INSTDIR\ethps.ico"
  WriteRegStr HKCU "${UNINST}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNINST}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${UNINST}" "NoModify" 1
  WriteRegDWORD HKCU "${UNINST}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  ; ETHPS's own uninstall first: it asks what to keep (settings, local model, tools) before removing anything.
  IfFileExists "$INSTDIR\ETHPS\ethps.cmd" 0 +2
    ExecWait '"$SYSDIR\cmd.exe" /c ""$INSTDIR\ETHPS\Uninstall ETHPS.cmd""'
  Delete "$SMPROGRAMS\ETHPS.lnk"
  Delete "$DESKTOP\ETHPS.lnk"
  DeleteRegKey HKCU "${UNINST}"
  RMDir /r "$INSTDIR"
SectionEnd
