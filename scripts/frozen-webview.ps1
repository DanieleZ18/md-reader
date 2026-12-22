# Real-window check of what the app does when one of its WebView2 processes stops
# working. Background: on 2026-12-22 WebView2's crash handler ran out of memory while
# it had the GPU process suspended, so that process stayed frozen. The picture
# stopped, closing the window never finished, and the stuck process swallowed every
# later launch.
#
#   recover      GPU process frozen, window open: does the picture come back?
#   close        GPU process frozen, window closed: does the process end?
#   relaunch     the same, then started again with another file: does it open?
#   page-gone    page process ended: does the document come back, and does it close?
#   page-close   page process ended, closed at once: does it close without a page?
#   page-frozen  page process frozen, clicked on: does the page come back?
#   page-frozen-close  page process frozen, window closed: does the process end?
#   webview-gone browser process ended: does the app come back by itself?
#   ask          our own main thread stuck, window open, started again: does it ask
#                before ending the stuck one, and do as it is told?
#
# The build must carry its own identifier, so it shares nothing (lock, data folder,
# WebView2 processes) with the MD Reader the user is running. Put this in a file and
# pass it with --config:  {"identifier":"local.mdreader.test"}
#
# -FirstExe: for relaunch, an older build to get stuck first.
# Prints one line per case; exit code 0 when all are fine.
# ASCII only: Windows PowerShell 5.1 misreads UTF-8 without a BOM.
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [ValidateSet('recover', 'close', 'relaunch', 'page-gone', 'page-close', 'page-frozen', 'page-frozen-close', 'webview-gone', 'ask')]
  [string[]]$Case = @('recover', 'close', 'relaunch', 'page-gone', 'page-close', 'page-frozen', 'page-frozen-close', 'webview-gone', 'ask'),
  [string]$FirstExe = '',
  [string]$Identifier = 'local.mdreader.test',
  [string]$OutDir = 'work\frozen-webview',
  [int]$WaitSeconds = 12
)
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
function Full([string]$p) { if ([IO.Path]::IsPathRooted($p)) { [IO.Path]::GetFullPath($p) } else { [IO.Path]::GetFullPath((Join-Path $repo $p)) } }
$Exe = Full $Exe
$OutDir = Full $OutDir
$FirstExe = if ($FirstExe) { Full $FirstExe } else { $Exe }
if ($Identifier -eq 'local.mdreader.app') { Write-Output 'refusing to run against the real identifier'; exit 2 }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$harness = Join-Path $repo 'work\harness'
New-Item -ItemType Directory -Force -Path $harness | Out-Null

Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
public static class Fz {
  delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, P p, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int InternalGetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out RECT r, int cb);
  [DllImport("kernel32.dll")] static extern IntPtr OpenThread(uint a, bool i, int tid);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  [DllImport("kernel32.dll")] static extern uint SuspendThread(IntPtr h);
  [StructLayout(LayoutKind.Sequential)] struct RECT { public int L, T, R, B; }
  static string Cls(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  public static string Title(IntPtr h) { var s = new StringBuilder(512); InternalGetWindowText(h, s, 512); return s.ToString(); }
  public static IntPtr AppWindow(int pid) { IntPtr r = IntPtr.Zero; EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && Cls(h) == "Tauri Window") { r = h; return false; } return true; }, IntPtr.Zero); return r; }
  public static int GpuPid(IntPtr main) { uint r = 0; EnumChildWindows(main, (h, l) => { if (Cls(h) == "Intermediate D3D Window") { GetWindowThreadProcessId(h, out r); return false; } return true; }, IntPtr.Zero); return (int)r; }
  public static bool Freeze(int tid) { IntPtr t = OpenThread(2, false, tid); if (t == IntPtr.Zero) return false; uint p = SuspendThread(t); CloseHandle(t); return p != 0xFFFFFFFF; }
  public static void Close(IntPtr h) { PostMessage(h, 0x10, IntPtr.Zero, IntPtr.Zero); }
  // a click into the page, without the real mouse
  public static void Click(IntPtr main) { IntPtr t = IntPtr.Zero; EnumChildWindows(main, (h, l) => { if (Cls(h) == "Chrome_RenderWidgetHostHWND") { t = h; return false; } return true; }, IntPtr.Zero); var at = new IntPtr(0x00C801F4); PostMessage(t, 0x200, IntPtr.Zero, at); PostMessage(t, 0x201, new IntPtr(1), at); PostMessage(t, 0x202, IntPtr.Zero, at); }
  public static int ThreadOf(IntPtr h) { uint p; return (int)GetWindowThreadProcessId(h, out p); }
  public static IntPtr Dialog(int pid) { IntPtr r = IntPtr.Zero; EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && Cls(h) == "#32770") { r = h; return false; } return true; }, IntPtr.Zero); return r; }
  // 6 = yes, 7 = no
  public static void Answer(IntPtr dialog, int button) { PostMessage(dialog, 0x111, new IntPtr(button), IntPtr.Zero); }
  // on top without taking the focus, so that a screen copy sees the window
  public static void Raise(IntPtr h) { SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 0x13); }
  public static Bitmap Shot(IntPtr h) { RECT r; DwmGetWindowAttribute(h, 9, out r, 16); var b = new Bitmap(r.R - r.L, r.B - r.T, PixelFormat.Format32bppArgb); using (var g = Graphics.FromImage(b)) g.CopyFromScreen(r.L, r.T, 0, 0, b.Size); return b; }
  // percentage of dark pixels, that is of text in the light theme: none in a blank window
  public static double Ink(Bitmap a) { int n = 0, all = 0; for (int y = 8; y < a.Height - 8; y += 2) for (int x = 8; x < a.Width - 8; x += 2) { all++; var c = a.GetPixel(x, y); if (c.R + c.G + c.B < 240) n++; } return 100.0 * n / all; }
  // percentage of pixels that differ between two captures
  public static double Diff(Bitmap a, Bitmap b) {
    if (a.Width != b.Width || a.Height != b.Height) return 100;
    var r = new Rectangle(0, 0, a.Width, a.Height);
    var x = a.LockBits(r, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb); var y = b.LockBits(r, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
    int n = a.Width * a.Height; var p = new int[n]; var q = new int[n]; Marshal.Copy(x.Scan0, p, 0, n); Marshal.Copy(y.Scan0, q, 0, n); a.UnlockBits(x); b.UnlockBits(y);
    int d = 0; for (int i = 0; i < n; i++) { int u = p[i], v = q[i]; if (Math.Abs((u & 255) - (v & 255)) + Math.Abs((u >> 8 & 255) - (v >> 8 & 255)) + Math.Abs((u >> 16 & 255) - (v >> 16 & 255)) > 24) d++; }
    return 100.0 * d / n;
  }
}
'@
[void][Fz]::SetProcessDpiAwarenessContext([IntPtr](-4))

$script:started = @()
function Start-App([string]$exePath, [string]$file) {
  $log = Join-Path $OutDir ('perf-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.log')
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exePath
  $psi.Arguments = '"' + $file + '"'
  $psi.UseShellExecute = $false
  $psi.WorkingDirectory = $repo
  foreach ($e in @{ MDR_PERF_LOG = $log; MDR_NO_FOCUS = '1'; MDR_SESSION_KEY = 'harness'; MDR_THEME = 'light' }.GetEnumerator()) { $psi.EnvironmentVariables[$e.Key] = $e.Value }
  $p = [System.Diagnostics.Process]::Start($psi)
  $script:started += $p
  return @{ Proc = $p; Log = $log }
}
# milliseconds until the condition holds, or -1
function Wait-Until([scriptblock]$cond, [double]$seconds = $WaitSeconds) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($sw.Elapsed.TotalSeconds -lt $seconds) { if (& $cond) { return [int]$sw.ElapsedMilliseconds }; Start-Sleep -Milliseconds 40 }
  return -1
}
# how often a page of this app came up with its document
function Shown($app) { @(Get-Content $app.Log -ErrorAction SilentlyContinue | Where-Object { $_ -match '^doc\t' }).Count }
function Helpers([int]$appPid) {
  $all = @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'")
  $browser = $all | Where-Object { $_.ParentProcessId -eq $appPid } | Select-Object -First 1
  $out = @{ browser = $browser.ProcessId }
  foreach ($k in ($all | Where-Object { $browser -and $_.ParentProcessId -eq $browser.ProcessId })) { if ($k.CommandLine -match '--type=([a-z\-]+)') { $out[$Matches[1]] = $k.ProcessId } }
  return $out
}
function Test-WebViews { @(Get-CimInstance Win32_Process -Filter "Name='msedgewebview2.exe'" | Where-Object { $_.CommandLine -like "*$Identifier\EBWebView*" }) }
# only what this script started, and WebView2 processes that carry the test identifier
function Clear-Leftovers {
  foreach ($p in $script:started) { if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }
  $exes = @($Exe, $FirstExe)
  Get-Process -Name ($exes | ForEach-Object { [IO.Path]::GetFileNameWithoutExtension($_) }) -ErrorAction SilentlyContinue | Where-Object { $exes -contains $_.Path } | Stop-Process -Force -ErrorAction SilentlyContinue
  Test-WebViews | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  $script:started = @()
}

function Run-Case([string]$name) {
  $r = [ordered]@{}
  $doc = Join-Path $harness 'frozen-a.md'
  $doc2 = Join-Path $harness 'frozen-b.md'
  [IO.File]::WriteAllText($doc, "# BEFORE`n`nfirst version of the text`n")
  [IO.File]::WriteAllText($doc2, "# SECOND FILE`n`nopened by a later launch`n")

  $app = Start-App $(if ($name -eq 'relaunch') { $FirstExe } else { $Exe }) $doc
  if ((Wait-Until { (Shown $app) -gt 0 } 25) -lt 0) { throw 'the app did not open its document' }
  $main = [Fz]::AppWindow($app.Proc.Id)
  if ((Wait-Until { [Fz]::GpuPid($main) -ne 0 } 10) -lt 0) { throw 'no GPU window' }
  Start-Sleep -Milliseconds 700
  $h = Helpers $app.Proc.Id

  if ($name -in 'recover', 'close', 'relaunch') {
    # the state of 2026-12-22: crash handler gone, every GPU thread left suspended
    $gpu = [Fz]::GpuPid($main)
    if ($h['crashpad-handler']) { Stop-Process -Id $h['crashpad-handler'] -Force }
    $r.frozenThreads = @((Get-Process -Id $gpu).Threads | Where-Object { [Fz]::Freeze($_.Id) }).Count
  }
  if ($name -like 'page-frozen*') {
    # the same accident, with the crash handler looking at the page process
    if ($h['crashpad-handler']) { Stop-Process -Id $h['crashpad-handler'] -Force }
    $r.frozenThreads = @((Get-Process -Id $h['renderer']).Threads | Where-Object { [Fz]::Freeze($_.Id) }).Count
  }
  $clock = [Diagnostics.Stopwatch]::StartNew()

  switch ($name) {
    'recover' {
      [Fz]::Raise($main)
      Start-Sleep -Milliseconds 300
      $before = [Fz]::Shot($main)
      # a document without unsaved edits reloads when its file changes
      [IO.File]::WriteAllText($doc, "# AFTER AFTER AFTER`n`nsecond version`n`n- one`n- two`n- three`n`n> quote`n")
      $r.blankAfterMs = -1
      $r.pictureBackAfterMs = -1
      while ($clock.Elapsed.TotalSeconds -lt $WaitSeconds) {
        Start-Sleep -Milliseconds 60
        $now = [Fz]::Shot($main); $at = [int]$clock.ElapsedMilliseconds
        $changed = [Fz]::Diff($before, $now) -gt 0.5
        $drawn = $changed -and [Fz]::Ink($now) -gt 0.3
        if ($changed -and -not $drawn -and $r.blankAfterMs -lt 0) { $r.blankAfterMs = $at }
        if ($drawn) { $r.pictureBackAfterMs = $at; $now.Save((Join-Path $OutDir 'recover.png')) }
        $now.Dispose()
        if ($drawn) { break }
      }
      # the same page process: nothing typed since the last save was lost
      $r.samePage = (Helpers $app.Proc.Id)['renderer'] -eq $h['renderer']
      $before.Dispose()
      [Fz]::Close($main)
      $r.closedAfterMs = Wait-Until { $app.Proc.HasExited } 5
      $r.ok = $r.pictureBackAfterMs -ge 0 -and $r.samePage -and $r.closedAfterMs -ge 0
    }
    'close' {
      [Fz]::Close($main)
      $r.closedAfterMs = Wait-Until { $app.Proc.HasExited }
      $r.exitCode = if ($app.Proc.HasExited) { $app.Proc.ExitCode } else { 'running' }
      [void](Wait-Until { (Test-WebViews).Count -eq 0 } 3)
      $r.webviewLeft = (Test-WebViews).Count
      $r.ok = $r.closedAfterMs -ge 0 -and $r.exitCode -eq 0 -and $r.webviewLeft -eq 0
    }
    'relaunch' {
      [Fz]::Close($main)
      Start-Sleep -Milliseconds 1000
      $r.firstStuck = -not $app.Proc.HasExited
      $again = Start-App $Exe $doc2
      $r.openedAfterMs = Wait-Until { (Shown $again) -gt 0 } ($WaitSeconds + 6)
      $r.title = [Fz]::Title([Fz]::AppWindow($again.Proc.Id))
      $r.ok = $r.openedAfterMs -ge 0 -and $r.title -like 'frozen-b.md*'
    }
    'page-gone' {
      [Fz]::Raise($main)
      Stop-Process -Id $h['renderer'] -Force
      $r.pageBackAfterMs = Wait-Until { (Shown $app) -gt 1 }
      Start-Sleep -Milliseconds 400
      $shot = [Fz]::Shot($main); $shot.Save((Join-Path $OutDir 'page-gone.png')); $shot.Dispose()
      $r.title = [Fz]::Title($main)
      [Fz]::Close($main)
      $r.closedAfterMs = Wait-Until { $app.Proc.HasExited } 5
      $r.ok = $r.pageBackAfterMs -ge 0 -and $r.title -like 'frozen-a.md*' -and $r.closedAfterMs -ge 0
    }
    'page-close' {
      Stop-Process -Id $h['renderer'] -Force
      Start-Sleep -Milliseconds 100
      [Fz]::Close($main)
      $r.closedAfterMs = Wait-Until { $app.Proc.HasExited }
      $r.ok = $r.closedAfterMs -ge 0
    }
    'page-frozen' {
      $r.pageBackAfterMs = Wait-Until { [Fz]::Click($main); Start-Sleep -Milliseconds 400; (Shown $app) -gt 1 } 40
      $r.title = [Fz]::Title($main)
      [Fz]::Close($main)
      $r.closedAfterMs = Wait-Until { $app.Proc.HasExited } 5
      $r.ok = $r.pageBackAfterMs -ge 0 -and $r.title -like 'frozen-a.md*' -and $r.closedAfterMs -ge 0
    }
    'page-frozen-close' {
      [Fz]::Close($main)
      $r.closedAfterMs = Wait-Until { $app.Proc.HasExited }
      $r.ok = $r.closedAfterMs -ge 0
    }
    'webview-gone' {
      Stop-Process -Id $h['browser'] -Force
      $exeName = [IO.Path]::GetFileNameWithoutExtension($Exe)
      $next = { Get-Process -Name $exeName -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe -and $_.Id -ne $app.Proc.Id } | Select-Object -First 1 }
      $r.backAfterMs = Wait-Until { (Shown $app) -gt 1 -and (& $next) }
      $p = & $next
      $w = if ($p) { [Fz]::AppWindow($p.Id) } else { [IntPtr]::Zero }
      $r.title = [Fz]::Title($w)
      if ($p) {
        [Fz]::Raise($w); Start-Sleep -Milliseconds 400
        $shot = [Fz]::Shot($w); $shot.Save((Join-Path $OutDir 'webview-gone.png')); $shot.Dispose()
        [Fz]::Close($w); $r.closedAfterMs = Wait-Until { $p.HasExited } 5
      }
      $r.ok = $r.backAfterMs -ge 0 -and $r.title -like 'frozen-a.md*'
    }
    'ask' {
      [void][Fz]::Freeze([Fz]::ThreadOf($main))
      $no = Start-App $Exe $doc2
      $r.askedAfterMs = Wait-Until { [Fz]::Dialog($no.Proc.Id) -ne [IntPtr]::Zero }
      [Fz]::Answer([Fz]::Dialog($no.Proc.Id), 7)
      $r.noEndsNewOne = (Wait-Until { $no.Proc.HasExited } 5) -ge 0
      $r.noKeepsOldOne = -not $app.Proc.HasExited
      $yes = Start-App $Exe $doc2
      [void](Wait-Until { [Fz]::Dialog($yes.Proc.Id) -ne [IntPtr]::Zero })
      [Fz]::Answer([Fz]::Dialog($yes.Proc.Id), 6)
      $r.yesOpensAfterMs = Wait-Until { (Shown $yes) -gt 0 }
      $r.yesEndsOldOne = $app.Proc.HasExited
      $r.ok = $r.askedAfterMs -ge 0 -and $r.noEndsNewOne -and $r.noKeepsOldOne -and $r.yesOpensAfterMs -ge 0 -and $r.yesEndsOldOne
    }
  }
  return $r
}

$bad = 0
foreach ($name in $Case) {
  try { $r = Run-Case $name } catch { $r = [ordered]@{ error = $_.Exception.Message; ok = $false } } finally { Clear-Leftovers }
  if (-not $r.ok) { $bad++ }
  $mark = if ($r.ok) { 'PASS' } else { 'FAIL' }
  $r.Remove('ok')
  Write-Output ("{0}  {1,-17}  {2}" -f $mark, $name, (($r.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join '  '))
}
exit $bad
