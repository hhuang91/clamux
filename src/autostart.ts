/** The VBScript that starts clamux hidden at Windows login, logging its output to a file. */
export function autostartVbs(node: string, script: string, argv: string[], logFile: string): string {
  // cmd /s /c "<line>" strips exactly the outer quotes; VBScript doubles every quote in a literal
  const cmdLine = `cmd.exe /d /s /c ""${node}" "${script}" ${argv.join(' ')} > "${logFile}" 2>&1"`;
  const literal = `"${cmdLine.replace(/"/g, '""')}"`;
  return `' clamux autostart (remove with: clamux autostart off)\r\nCreateObject("WScript.Shell").Run ${literal}, 0, False\r\n`;
}
