# Real-window check of what the app does when one of its WebView2 processes stops
# working. Background: on 2026-12-22 WebView2's crash handler ran out of memory while
# it had the GPU process suspended, so that process stayed frozen. The picture
# stopped, closing the window never finished, and the stuck process swallowed every
# later launch.
#
#   recover      GPU process frozen, window open: does the picture come back?
#   close        GPU process frozen, window closed: does the process end?
#   relaunch     the same, then started again with another file: does it open?
#   left-behind  WebView2's main process frozen and the app ended from outside, as Task
#                Manager does: does a new launch get past the processes left behind?
#   page-gone    page process ended: does the document come back, and does it close?
#   page-close   page process ended, closed at once: does it close without a page?
#   page-frozen  page process frozen, the mouse moves over it: does the page come back?
#   page-frozen-close  page process frozen, window closed: does the process end?
#   webview-gone browser process ended: does the app come back by itself, with the
#                document that was open, not with the one before it?
#   background   the same while the user works in another window: does the app stay
#                behind it, and is it a normal window once the user turns to it? Then
#                again with the window maximized, with a file opened while that one is
#                in the taskbar, and with a file opened while the app is coming back.
#                Only with -Case background: it comes to the front a few times, as it
#                does for a user.
#   ask          our own main thread stuck, window open, started again: does it ask
#                before ending the stuck one, and do as it is told?
#
# The build must carry its own identifier, so it shares nothing (lock, data folder,
# WebView2 processes) with the MD Reader the user is running. Put this in a file and
# pass it with --config:  {"identifier":"local.mdreader.test"}
#
# -FirstExe: for relaunch and left-behind, an older build to get stuck first.
# The other cases start the app with MDR_NO_FOCUS and fail if it comes to the front.
# Prints one line per case; exit code 0 when all are fine.
# ASCII only: Windows PowerShell 5.1 misreads UTF-8 without a BOM.
param(
  [Parameter(Mandatory = $true)][string]$Exe,
  [ValidateSet('recover', 'close', 'relaunch', 'left-behind', 'page-gone', 'page-close', 'page-frozen', 'page-frozen-close', 'webview-gone', 'background', 'ask')]
  [string[]]$Case = @('recover', 'close', 'relaunch', 'left-behind', 'page-gone', 'page-close', 'page-frozen', 'page-frozen-close', 'webview-gone', 'ask'),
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
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] static extern uint GetDpiForWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  // a minimized window stands at -32000
  public static bool OnScreen(IntPtr h) { RECT r; GetWindowRect(h, out r); return IsWindowVisible(h) && !IsIconic(h) && r.L > -10000; }
  // the middle one of the three buttons that the page draws
  public static void ClickMaximize(IntPtr main) { RECT r; GetClientRect(main, out r); double px = GetDpiForWindow(main) / 96.0; Click(main, (int)(r.R - 69 * px), (int)(16 * px)); }
  // the mouse passes over the page; unlike a click that does not bring the window to the front
  public static void Hover(IntPtr main, int x) { PostMessage(Page(main), 0x200, IntPtr.Zero, new IntPtr(200 << 16 | x)); }
  static IntPtr Page(IntPtr main) { IntPtr t = IntPtr.Zero; EnumChildWindows(main, (h, l) => { if (Cls(h) == "Chrome_RenderWidgetHostHWND") { t = h; return false; } return true; }, IntPtr.Zero); return t; }
  // a click into the page, without the real mouse
  static void Click(IntPtr main, int x, int y) { IntPtr t = Page(main); var at = new IntPtr(y << 16 | x); PostMessage(t, 0x200, IntPtr.Zero, at); PostMessage(t, 0x201, new IntPtr(1), at); PostMessage(t, 0x202, IntPtr.Zero, at); }
  public static int ThreadOf(IntPtr h) { uint p; return (int)GetWindowThreadProcessId(h, out p); }
  public static IntPtr Dialog(int pid) { IntPtr r = IntPtr.Zero; EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && Cls(h) == "#32770") { r = h; return false; } return true; }, IntPtr.Zero); return r; }
  // 6 = yes, 7 = no
  public static void Answer(IntPtr dialog, int button) { PostMessage(dialog, 0x111, new IntPtr(button), IntPtr.Zero); }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, int x, int y, uint d, IntPtr e);
  public static int Owner(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return (int)p; }
  // counts as input: only while someone is there does Windows keep a program in the background from coming forward
  public static void Present() { mouse_event(1, 0, 0, 0, IntPtr.Zero); }
  // on top without taking the focus, so that a screen copy sees the window
  public static void Raise(IntPtr h) { SetWindowPos(h, new IntPtr(-1), 0, 0, 0, 0, 0x13); }
  public static Bitmap Shot(IntPtr h) { RECT r; DwmGetWindowAttribute(h, 9, out r, 16); var b = new Bitmap(r.R - r.L, r.B - r.T, PixelFormat.Format32bppArgb); using (var g = Graphics.FromImage(b)) g.CopyFromScreen(r.L, r.T, 0, 0, b.Size); return b; }
  // dark pixels, that is text in the light theme, in one of four: none in a blank window of any size
  public static int Ink(Bitmap a) { int n = 0; for (int y = 8; y < a.Height - 8; y += 2) for (int x = 8; x < a.Width - 8; x += 2) { var c = a.GetPixel(x, y); if (c.R + c.G + c.B < 240) n++; } return n; }
  // how many pixels differ between two captures
  public static int Diff(Bitmap a, Bitmap b) {
    if (a.Width != b.Width || a.Height != b.Height) return int.MaxValue;
    var r = new Rectangle(0, 0, a.Width, a.Height);
    var x = a.LockBits(r, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb); var y = b.LockBits(r, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
    int n = a.Width * a.Height; var p = new int[n]; var q = new int[n]; Marshal.Copy(x.Scan0, p, 0, n); Marshal.Copy(y.Scan0, q, 0, n); a.UnlockBits(x); b.UnlockBits(y);
    int d = 0; for (int i = 0; i < n; i++) { int u = p[i], v = q[i]; if (Math.Abs((u & 255) - (v & 255)) + Math.Abs((u >> 8 & 255) - (v >> 8 & 255)) + Math.Abs((u >> 16 & 255) - (v >> 16 & 255)) > 24) d++; }
    return d;
  }
}
'@
[void][Fz]::SetProcessDpiAwarenessContext([IntPtr](-4))

$script:started = @()
$script:front = [IntPtr]::Zero
$script:cameForward = $false
# notes when a window of the tested build is in front
function Watch-Front {
  $w = [Fz]::GetForegroundWindow()
  if ($w -eq $script:front) { return }
  $script:front = $w
  if ((Get-Process -Id ([Fz]::Owner($w)) -ErrorAction SilentlyContinue).Path -eq $Exe) { $script:cameForward = $true }
}
function Start-App([string]$exePath, [string]$file, [switch]$LikeAUser) {
  $log = Join-Path $OutDir ('perf-' + [Guid]::NewGuid().ToString('N').Substring(0, 8) + '.log')
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exePath
  $psi.Arguments = '"' + $file + '"'
  $psi.UseShellExecute = $false
  $psi.WorkingDirectory = $repo
  foreach ($e in @{ MDR_PERF_LOG = $log; MDR_SESSION_KEY = 'harness'; MDR_THEME = 'light' }.GetEnumerator()) { $psi.EnvironmentVariables[$e.Key] = $e.Value }
  if (-not $LikeAUser) { $psi.EnvironmentVariables['MDR_NO_FOCUS'] = '1' }
  $p = [System.Diagnostics.Process]::Start($psi)
  $script:started += $p
  return @{ Proc = $p; Log = $log }
}
# milliseconds until the condition holds, or -1
function Wait-Until([scriptblock]$cond, [double]$seconds = $WaitSeconds) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  while ($sw.Elapsed.TotalSeconds -lt $seconds) { Watch-Front; if (& $cond) { return [int]$sw.ElapsedMilliseconds }; Start-Sleep -Milliseconds 40 }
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
# Minimizing puts the next window in front, showing it again does not take that back.
function Put-Behind([IntPtr]$w, [int]$owner) {
  [void][Fz]::ShowWindow($w, 6)
  if ((Wait-Until { [Fz]::Owner([Fz]::GetForegroundWindow()) -notin 0, $owner } 5) -lt 0) { throw 'no other window came to the front' }
  [void][Fz]::ShowWindow($w, 4)
  Start-Sleep -Milliseconds 400
}
# the process that the tested build has started in place of the given one
function Get-Successor([int]$not) { Get-Process -Name ([IO.Path]::GetFileNameWithoutExtension($Exe)) -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $Exe -and $_.Id -ne $not } | Select-Object -First 1 }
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

  $script:front = [IntPtr]::Zero
  $script:cameForward = $false
  if ($name -eq 'background') {
    # the window the user works in
    $form = "Add-Type -AssemblyName System.Windows.Forms; `$f = New-Object Windows.Forms.Form -Property @{ Text = 'the other window' }; [Windows.Forms.Application]::Run(`$f)"
    $other = Start-Process powershell -ArgumentList '-NoProfile', '-WindowStyle', 'Hidden', '-Command', $form -PassThru
    $script:started += $other
    if ((Wait-Until { $other.Refresh(); $other.MainWindowHandle -ne 0 } 15) -lt 0) { throw 'the other window did not open' }
  }
  if ($name -eq 'webview-gone') {
    # leaves the other document as the last one on the disk
    $older = Start-App $Exe $doc2
    if ((Wait-Until { (Shown $older) -gt 0 } 25) -lt 0) { throw 'the app did not open its document' }
    Start-Sleep -Milliseconds 700
    [Fz]::Close([Fz]::AppWindow($older.Proc.Id))
    if ((Wait-Until { $older.Proc.HasExited }) -lt 0) { throw 'the app did not close' }
  }
  $app = Start-App $(if ($name -in 'relaunch', 'left-behind') { $FirstExe } else { $Exe }) $doc -LikeAUser:($name -eq 'background')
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
  if ($name -eq 'left-behind') {
    # frozen like this it does not notice that the app is gone, and keeps its lock
    if ($h['crashpad-handler']) { Stop-Process -Id $h['crashpad-handler'] -Force }
    $r.frozenThreads = @((Get-Process -Id $h['browser']).Threads | Where-Object { [Fz]::Freeze($_.Id) }).Count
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
        # numbers, not shares: in a large window a few lines of text are a small share
        $changed = [Fz]::Diff($before, $now) -gt 2000
        $drawn = $changed -and [Fz]::Ink($now) -gt 900
        if ($changed -and -not $drawn -and $r.blankAfterMs -lt 0) { $r.blankAfterMs = $at }
        if ($drawn) { $r.pictureBackAfterMs = $at }
        # the last one shows what is wrong if it never does
        if ($drawn -or $clock.Elapsed.TotalSeconds -ge $WaitSeconds) { $now.Save((Join-Path $OutDir 'recover.png')) }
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
    'left-behind' {
      Stop-Process -Id $app.Proc.Id -Force
      Start-Sleep -Milliseconds 1500
      $r.leftBehind = (Test-WebViews).Count
      $again = Start-App $Exe $doc2
      $r.openedAfterMs = Wait-Until { (Shown $again) -gt 0 }
      $r.title = [Fz]::Title([Fz]::AppWindow($again.Proc.Id))
      $r.ok = $r.leftBehind -gt 0 -and $r.openedAfterMs -ge 0 -and $r.title -like 'frozen-b.md*'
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
      $r.pageBackAfterMs = Wait-Until { [Fz]::Hover($main, (Get-Random -Minimum 400 -Maximum 600)); Start-Sleep -Milliseconds 400; (Shown $app) -gt 1 } 40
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
      # WebView2 writes to the disk what the page stores, but only after some seconds
      Start-Sleep -Milliseconds 2500
      Stop-Process -Id $h['browser'] -Force
      $r.backAfterMs = Wait-Until { (Shown $app) -gt 1 -and (Get-Successor $app.Proc.Id) }
      $p = Get-Successor $app.Proc.Id
      $w = if ($p) { [Fz]::AppWindow($p.Id) } else { [IntPtr]::Zero }
      $r.title = [Fz]::Title($w)
      if ($p) {
        [Fz]::Raise($w); Start-Sleep -Milliseconds 400
        $shot = [Fz]::Shot($w); $shot.Save((Join-Path $OutDir 'webview-gone.png')); $shot.Dispose()
        [Fz]::Close($w); $r.closedAfterMs = Wait-Until { $p.HasExited } 5
      }
      $r.ok = $r.backAfterMs -ge 0 -and $r.title -like 'frozen-a.md*'
    }
    'background' {
      $p = $app.Proc
      $w = $main
      $r.ok = $true
      if ([Fz]::IsZoomed($w)) {
        # the window comes back the way the last run left it
        [Fz]::ClickMaximize($w)
        if ((Wait-Until { -not [Fz]::IsZoomed($w) } 3) -lt 0) { throw 'the window stays maximized' }
      }
      foreach ($size in 'normal', 'maximized') {
        if ($size -eq 'maximized') {
          # the user turns to the window that came back, and presses its button
          foreach ($how in 6, 9) { [void][Fz]::ShowWindow($w, $how); Start-Sleep -Milliseconds 400 }
          [Fz]::ClickMaximize($w)
          $r.buttonWorks = (Wait-Until { [Fz]::IsZoomed($w) } 3) -ge 0
          Start-Sleep -Milliseconds 300
          $r.stillThere = [Fz]::IsWindowVisible($w)
          if (-not ($r.buttonWorks -and $r.stillThere)) { $r.ok = $false; break }
        }
        Put-Behind $w $p.Id
        $front = [Fz]::GetForegroundWindow()
        $script:cameForward = $false
        $before = Shown $app
        $last = $p.Id
        [Fz]::Present()
        Stop-Process -Id (Helpers $last)['browser'] -Force
        $back = Wait-Until { (Shown $app) -gt $before -and (Get-Successor $last) }
        [void](Wait-Until { $false } 1)
        $r["$($size)BackAfterMs"] = $back
        $p = Get-Successor $last
        if (-not $p) { $r.ok = $false; break }
        $w = [Fz]::AppWindow($p.Id)
        $same = [Fz]::GetForegroundWindow() -eq $front -and -not $script:cameForward
        $r["$($size)StaysBehind"] = $same
        if (-not $same -or $back -lt 0 -or [Fz]::IsZoomed($w) -ne ($size -eq 'maximized')) { $r.ok = $false }
      }
      if ($r.ok) {
        # minimized from outside, as with Win+M, and then a file is opened in the Explorer
        [void][Fz]::ShowWindow($w, 7)
        Start-Sleep -Milliseconds 400
        [void](Start-App $Exe $doc2 -LikeAUser)
        $r.takesFile = (Wait-Until { [Fz]::Title($w) -like 'frozen-b.md*' -and [Fz]::GetForegroundWindow() -eq $w } 5) -ge 0
        Start-Sleep -Milliseconds 300
        $r.onScreen = [Fz]::OnScreen($w)
        $r.ok = $r.takesFile -and $r.onScreen
      }
      if ($r.ok) {
        # opened in the Explorer before the app that comes back shows its window
        Put-Behind $w $p.Id
        $last = $p.Id
        Stop-Process -Id (Helpers $last)['browser'] -Force
        [void](Wait-Until { Get-Successor $last } 5)
        Start-Sleep -Milliseconds 150
        $p = Get-Successor $last
        [void](Start-App $Exe $doc -LikeAUser)
        $r.comesWhenAsked = (Wait-Until { $w = [Fz]::AppWindow($p.Id); [Fz]::Title($w) -like 'frozen-a.md*' -and [Fz]::GetForegroundWindow() -eq $w } 5) -ge 0
        $r.ok = $r.comesWhenAsked -and [Fz]::OnScreen([Fz]::AppWindow($p.Id))
      }
      # a window that the user has turned to is in front, as it should be
      $script:cameForward = $false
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
      # a question is meant to be seen
      $script:cameForward = $false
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
  Write-Output ("{0}  {1,-17}  {2}" -f $mark, $name, (($r.GetEnumerator() | ForEach-Object { "$($_.Key)=$($_.Value)" }) -join '  '))
}
exit $bad
