; Mreader NSIS installer/uninstaller hooks (HKCU, no elevation needed)
; Registers:
;   1) Explorer background right-click -> "用 Mreader 新建 Markdown 文档" (opens directly into editor)
;   2) Explorer "New" submenu -> Markdown 文档 (.md) via .md\ShellNew
;   3) File right-click -> "用 Mreader 打开"

!macro NSIS_HOOK_POSTINSTALL
  ; 1. Directory background right-click -> New Markdown document in Mreader
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\MreaderNewMd" "" "用 Mreader 新建 Markdown 文档"
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\MreaderNewMd" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\Background\shell\MreaderNewMd\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" --new-in "%V"'

  ; Also on folder icon right-click
  WriteRegStr HKCU "Software\Classes\Directory\shell\MreaderNewMd" "" "用 Mreader 新建 Markdown 文档"
  WriteRegStr HKCU "Software\Classes\Directory\shell\MreaderNewMd" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\Directory\shell\MreaderNewMd\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" --new-in "%1"'

  ; 2. Windows Explorer "New" menu -> Markdown Document (.md)
  WriteRegStr HKCU "Software\Classes\.md\ShellNew" "NullFile" ""

  ; 3. File right-click -> Open with Mreader
  WriteRegStr HKCU "Software\Classes\*\shell\OpenWithMreader" "" "用 Mreader 打开"
  WriteRegStr HKCU "Software\Classes\*\shell\OpenWithMreader" "Icon" '"$INSTDIR\${MAINBINARYNAME}.exe",0'
  WriteRegStr HKCU "Software\Classes\*\shell\OpenWithMreader\command" "" '"$INSTDIR\${MAINBINARYNAME}.exe" "%1"'

  ; Notify Explorer immediately
  System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\MreaderNewMd"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\MreaderNewMd"
  DeleteRegKey HKCU "Software\Classes\*\shell\OpenWithMreader"
  DeleteRegValue HKCU "Software\Classes\.md\ShellNew" "NullFile"
  DeleteRegKey /ifempty HKCU "Software\Classes\.md\ShellNew"
  System::Call 'shell32.dll::SHChangeNotify(i 0x08000000, i 0, p 0, p 0)'
!macroend
