!macro NSIS_HOOK_PREINSTALL
  ; Gracefully terminate any lingering bundled runtime\node.exe belonging to this install folder
  ; so Windows never blocks overwriting runtime\node.exe during in-app or manual upgrades.
  ; Strictly matches $INSTDIR\runtime\node.exe — unrelated user Node.js processes are never touched.
  nsExec::ExecToStack `powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "Get-Process -Name node -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.Equals('$INSTDIR\runtime\node.exe', [System.StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue"`
  Pop $0
  Pop $1
  Sleep 400
!macroend
