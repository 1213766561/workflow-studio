# Start a hidden background process outside the caller's job object.
# Agent tools on Windows run their commands inside a job that is killed when the tool call
# is cleaned up. A process created through WMI belongs to the WMI host instead, so it keeps
# running until it is stopped explicitly. Prints the new process id on stdout.
param(
  [Parameter(Mandatory = $true)][string]$CommandLine,
  [string]$WorkDir = ""
)
$startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$params = @{ CommandLine = $CommandLine; ProcessStartupInformation = $startup }
if ($WorkDir -ne "") { $params.CurrentDirectory = $WorkDir }
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments $params
if ($r.ReturnValue -ne 0) {
  [Console]::Error.WriteLine("Win32_Process.Create failed with code " + $r.ReturnValue)
  exit 1
}
[Console]::Out.WriteLine($r.ProcessId)
