# Real-window check of where the window comes back, see src-tauri/src/place.rs.
#
#   gone       saved on a monitor that is not there: is it back on a screen, whole?
#   edge       at the right edge of the screen: does it stay exactly there, twice?
#   minimized  maximized, minimized, closed: does it come back maximized?
#   restore    maximized, minimized, maximized again, closed, and started once more:
#              does restoring it down give the place and the size from before?
#
# The build must carry its own identifier, see frozen-webview.ps1. Nothing is read
# from or written to the window state of the MD Reader the user is running.
# None of this may bring the window to the front, not even maximized: that fails too.
# Prints one line per case; exit code 0 when all are fine.
# ASCII only: Windows PowerShell 5.1 misreads UTF-8 without a BOM.
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [ValidateSet('gone', 'edge', 'minimized', 'restore')]
  [string[]]$Case = @('gone', 'edge', 'minimized', 'restore'),
  [string]$Identifier = 'local.mdreader.test',
  [string]$OutDir = 'work\window-place',
  [int]$WaitSeconds = 20
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
function Full([string]$p) { if ([IO.Path]::IsPathRooted($p)) { [IO.Path]::GetFullPath($p) } else { [IO.Path]::GetFullPath((Join-Path $repo $p)) } }
$Exe = Full $Exe
$OutDir = Full $OutDir
if ($Identifier -eq 'local.mdreader.app') { Write-Output 'refusing to run against the real identifier'; exit 2 }
if ([Text.Encoding]::ASCII.GetString([IO.File]::ReadAllBytes($Exe)).IndexOf($Identifier, [StringComparison]::Ordinal) -lt 0) { Write-Output "this build does not carry the identifier $Identifier"; exit 2 }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$stateDir = Join-Path $env:APPDATA $Identifier
New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
$stateFile = Join-Path $stateDir '.window-state.harness.json'
$log = Join-Path $OutDir 'perf.log'

Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class Wp {
  delegate bool P(IntPtr h, IntPtr l);
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int c);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  public static int FrontPid() { uint p; GetWindowThreadProcessId(GetForegroundWindow(), out p); return (int)p; }
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] public static extern uint GetDpiForSystem();
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  public static IntPtr AppWindow(int pid) { IntPtr r = IntPtr.Zero; EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && Cls(h) == "Tauri Window") { r = h; return false; } return true; }, IntPtr.Zero); return r; }
  public static RECT Place(IntPtr h) { RECT r; GetWindowRect(h, out r); return r; }
  public static RECT Client(IntPtr h) { RECT r; GetClientRect(h, out r); return r; }
  public static void Close(IntPtr h) { PostMessage(h, 0x10, IntPtr.Zero, IntPtr.Zero); }
  // neither of these activates the window
  public static void Minimize(IntPtr h) { ShowWindowAsync(h, 7); }
  // a minimized one becomes maximized again if it was, a maximized one normal
  public static void Restore(IntPtr h) { ShowWindowAsync(h, 4); }
}
'@
[void][Wp]::SetProcessDpiAwarenessContext([IntPtr](-4))
$work = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
# what the plugin saves counts the invisible border on the left
$border = [int][Math]::Round(8 * [Wp]::GetDpiForSystem() / 96)
$place = @{ x = $work.Left + 200; y = $work.Top + 150; w = [int]($work.Width * 0.6); h = [int]($work.Height * 0.6) }

$script:started = @()
$script:cameForward = $false
# milliseconds until the condition holds, or -1
function Wait-Until([scriptblock]$cond, [double]$seconds = $WaitSeconds) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($sw.Elapsed.TotalSeconds -lt $seconds) {
    if (@($script:started.Id) -contains [Wp]::FrontPid()) { $script:cameForward = $true }
    if (& $cond) { return [int]$sw.ElapsedMilliseconds }
    Start-Sleep -Milliseconds 15
  }
  return -1
}
function Save-State($p, [bool]$maximized) {
  $corner = if ($maximized) { @{ x = $work.Left - $border; y = $work.Top - $border } } else { $p }
  $s = @{ main = @{ x = $corner.x; y = $corner.y; prev_x = $p.x; prev_y = $p.y; width = $p.w; height = $p.h; maximized = $maximized; visible = $true; decorated = $false; fullscreen = $false } }
  [IO.File]::WriteAllText($stateFile, ($s | ConvertTo-Json))
}
function Read-State { (Get-Content $stateFile -Raw | ConvertFrom-Json).main }
function Start-App {
  [IO.File]::WriteAllText($log, '')
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Exe
  $psi.UseShellExecute = $false
  $psi.WorkingDirectory = $repo
  foreach ($e in @{ MDR_PERF_LOG = $log; MDR_NO_FOCUS = '1'; MDR_SESSION_KEY = 'harness'; MDR_THEME = 'light' }.GetEnumerator()) { $psi.EnvironmentVariables[$e.Key] = $e.Value }
  $p = [System.Diagnostics.Process]::Start($psi)
  $script:started += $p
  if ((Wait-Until { @(Get-Content $log -ErrorAction SilentlyContinue | Where-Object { $_ -match '^(doc|empty)\t' }).Count -gt 0 }) -lt 0) { throw 'the window did not come up' }
  Start-Sleep -Milliseconds 400
  return @{ Proc = $p; Window = [Wp]::AppWindow($p.Id) }
}
function Stop-App($app) {
  [Wp]::Close($app.Window)
  if ((Wait-Until { $app.Proc.HasExited } 8) -lt 0) { throw 'the window did not close' }
}
# only what this script started
function Clear-Leftovers {
  foreach ($p in $script:started) { if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }
  $script:started = @()
}
function Start-Maximized {
  $app = Start-App
  if (-not [Wp]::IsZoomed($app.Window)) { throw 'did not start maximized' }
  return $app
}

function Run-Case([string]$name) {
  $r = [ordered]@{}
  $script:cameForward = $false
  switch ($name) {
    'gone' {
      Save-State @{ x = 60000; y = 100; w = $work.Width + 700; h = $work.Height + 300 } $false
      $app = Start-App
      $p = [Wp]::Place($app.Window)
      $r.window = "$($p.L),$($p.T),$($p.R),$($p.B)"
      $r.screen = "$($work.Left),$($work.Top),$($work.Right),$($work.Bottom)"
      $slack = 2 * $border
      $r.ok = $p.L -ge $work.Left - $slack -and $p.R -le $work.Right + $slack -and $p.T -ge $work.Top -and $p.B -le $work.Bottom + $slack
      Stop-App $app
    }
    'edge' {
      $w = $place.w
      $x = $work.Right - $w - $border
      Save-State @{ x = $x; y = $work.Top; w = $w; h = $work.Height } $false
      $seen = foreach ($i in 1, 2) {
        $app = Start-App
        $p = [Wp]::Place($app.Window)
        "$($p.L),$($p.T),$($p.R),$($p.B)"
        Stop-App $app
      }
      $r.first = $seen[0]
      $r.second = $seen[1]
      $r.ok = $seen[0] -eq $seen[1] -and $seen[0].StartsWith("$x,$($work.Top),")
    }
    'minimized' {
      Save-State $place $true
      $app = Start-Maximized
      [Wp]::Minimize($app.Window)
      $r.minimized = (Wait-Until { [Wp]::IsIconic($app.Window) } 3) -ge 0
      Start-Sleep -Milliseconds 300
      Stop-App $app
      $r.saved = "maximized=$((Read-State).maximized)"
      $app = Start-App
      $r.maximizedAgain = [Wp]::IsZoomed($app.Window)
      Stop-App $app
      $r.ok = $r.minimized -and $r.maximizedAgain
    }
    'restore' {
      Save-State $place $true
      $app = Start-Maximized
      [Wp]::Minimize($app.Window)
      [void](Wait-Until { [Wp]::IsIconic($app.Window) } 3)
      Start-Sleep -Milliseconds 300
      [Wp]::Restore($app.Window)
      $r.maximizedAgain = (Wait-Until { [Wp]::IsZoomed($app.Window) } 3) -ge 0
      Start-Sleep -Milliseconds 300
      Stop-App $app
      $s = Read-State
      $r.saved = "$($s.prev_x),$($s.prev_y) $($s.width)x$($s.height)"
      $app = Start-Maximized
      [Wp]::Restore($app.Window)
      [void](Wait-Until { -not [Wp]::IsZoomed($app.Window) } 3)
      Start-Sleep -Milliseconds 300
      $p = [Wp]::Place($app.Window)
      $c = [Wp]::Client($app.Window)
      $r.restored = "$($p.L),$($p.T) $($c.R)x$($c.B)"
      $r.expected = "$($place.x),$($place.y) $($place.w)x$($place.h)"
      Stop-App $app
      $r.ok = $r.maximizedAgain -and $r.saved -eq $r.expected -and $r.restored -eq $r.expected
    }
  }
  if ($script:cameForward) { $r.cameForward = $true; $r.ok = $false }
  return $r
}

$bad = 0
foreach ($name in $Case) {
  try { $r = Run-Case $name } catch { $r = [ordered]@{ error = $_.Exception.Message; ok = $false } } finally { Clear-Leftovers }
  if (-not $r.ok) { $bad++ }
  $mark = if ($r.ok) { 'PASS' } else { 'FAIL' }
  $r.Remove('ok')
  Write-Output ("{0}  {1,-10}  {2}" -f $mark, $name, (($r.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join '  '))
}
exit $bad
