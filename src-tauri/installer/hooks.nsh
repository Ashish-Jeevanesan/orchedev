; src-tauri/installer/hooks.nsh
; NSIS Installer and Uninstaller Hooks for OrcheDev (BUG-027)

!macro NSIS_HOOK_POSTUNINSTALL
  DetailPrint "Cleaning OrcheDev external integrations..."

  ; 1. Clean up Gemini CLI extension files and prune folder non-recursively
  Delete "$PROFILE\.gemini\extensions\orchedev-workbench\gemini-extension.json"
  Delete "$PROFILE\.gemini\extensions\orchedev-workbench\gemini-extension.json.tmp_*"
  RMDir "$PROFILE\.gemini\extensions\orchedev-workbench"

  ; 2. Clean up explicit OrcheDev temporary session files
  Delete "$TEMP\orchedev_session.json"
  DetailPrint "Removed temporary session file: $TEMP\orchedev_session.json"
  Delete "$TEMP\orchedev_gemini_guard_policy.toml"
  DetailPrint "Removed temporary policy file: $TEMP\orchedev_gemini_guard_policy.toml"
  Delete "$TEMP\orchedev_claude_settings*.json"
  DetailPrint "Removed temporary Claude settings: $TEMP\orchedev_claude_settings*.json"
  Delete "$TEMP\orchedev_claude_mcp_config*.json"
  DetailPrint "Removed temporary Claude MCP configs: $TEMP\orchedev_claude_mcp_config*.json"

  ; 3. Data directory removal if "Delete application data" checkbox was ticked
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    ReadRegStr $0 HKCU "Software\OrcheDev" "DataDir"
    ${If} $0 == ""
      StrCpy $0 "$PROFILE\OrcheDev"
    ${EndIf}

    ; Strip trailing backslash if present before comparisons
    StrCpy $1 $0 1 -1
    ${If} $1 == "\"
      StrCpy $0 $0 -1
    ${EndIf}

    StrLen $2 $0

    ; Strict anti-disaster safety checks before recursive removal
    ${If} $0 != ""
    ${AndIf} $0 != "$PROFILE"
    ${AndIf} $0 != "$WINDIR"
    ${AndIf} $0 != "$PROGRAMFILES"
    ${AndIf} $0 != "$PROGRAMFILES64"
    ${AndIf} $0 != "$LOCALAPPDATA"
    ${AndIf} $0 != "$APPDATA"
    ${AndIf} $2 > 3
    ${AndIfNot} ${FileExists} "$0\.git"
    ${AndIfNot} ${FileExists} "$0\package.json"
    ${AndIf} ${FileExists} "$0\data\orchedev.db"
      RMDir /r "$0"
      DetailPrint "Deleted OrcheDev user data: $0"
    ${Else}
      DetailPrint "Skipped user data removal (safety checks failed or no database found in $0)"
    ${EndIf}

    DeleteRegKey HKCU "Software\OrcheDev"
  ${EndIf}
!macroend
