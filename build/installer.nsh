# Custom NSIS include for electron-builder (nsis.include -> build/installer.nsh).
#
# Why this exists:
# app-builder-lib's default CHECK_APP_RUNNING runs
#   nsExec::Exec `%SYSTEMROOT%\System32\cmd.exe /c tasklist ... | ...\find.exe ...`
# nsExec hands that string straight to CreateProcess, which does not expand
# environment variables, so the command never runs and the check always reports
# "not running" — even when OurCode IDE is still open. The installer then runs
# the previous version's uninstaller while the app still holds its DLLs; that
# uninstaller cannot rename the locked files, aborts, and the upgrade fails with
# the misleading "cannot be closed" dialog.
#
# Fix: detect the process with $SYSDIR (expanded by NSIS at compile time) and
# close the app before the old uninstaller is started.

!include "LogicLib.nsh"

!macro customCheckAppRunning
  nsExec::Exec `"$SYSDIR\cmd.exe" /c tasklist /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO csv | "$SYSDIR\find.exe" "${APP_EXECUTABLE_FILENAME}"`
  Pop $R0
  ${If} $R0 == 0
    ${IfNot} ${Silent}
      MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK doStopApp
      Quit
      doStopApp:
    ${EndIf}

    DetailPrint `Closing running "${PRODUCT_NAME}"...`
    nsExec::Exec `"$SYSDIR\taskkill.exe" /f /im "${APP_EXECUTABLE_FILENAME}"`
    Pop $R0
    Sleep 1500

    # Give the OS a moment to release file handles, then retry once in case a
    # child process (renderer/GPU helper) survived the first kill.
    nsExec::Exec `"$SYSDIR\cmd.exe" /c tasklist /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO csv | "$SYSDIR\find.exe" "${APP_EXECUTABLE_FILENAME}"`
    Pop $R0
    ${If} $R0 == 0
      nsExec::Exec `"$SYSDIR\taskkill.exe" /f /im "${APP_EXECUTABLE_FILENAME}"`
      Pop $R0
      Sleep 1500
    ${EndIf}
  ${EndIf}
!macroend
