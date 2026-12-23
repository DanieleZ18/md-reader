param(
  [string]$Exe = "src-tauri\target\release\app.exe",
  [string]$OutDir = "work\startup-frames",
  [Parameter(Mandatory = $true)][string]$Label,
  [int]$Launches = 3,
  [string]$File = "tests\fixtures\showcase.md",
  [int]$FrameCount = 12,
  [int]$FinalDelayMs = 1500,
  [int]$DiffThreshold = 24,
  [string]$SessionKey = 'harness',
  # of the build: one with its own keeps its window state in its own folder
  [string]$Identifier = 'local.mdreader.app',
  [switch]$Maximized
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
if (-not [IO.Path]::IsPathRooted($Exe)) { $Exe = Join-Path $repo $Exe }
if (-not [IO.Path]::IsPathRooted($OutDir)) { $OutDir = Join-Path $repo $OutDir }
if (-not [IO.Path]::IsPathRooted($File)) { $File = Join-Path $repo $File }
$Exe = [IO.Path]::GetFullPath($Exe)
$OutDir = [IO.Path]::GetFullPath($OutDir)
$File = [IO.Path]::GetFullPath($File)
$labelDir = Join-Path $OutDir $Label
New-Item -ItemType Directory -Force -Path $labelDir | Out-Null

# Launch against a copy in work/harness, never the repo fixture itself.
$harnessDir = Join-Path $repo 'work\harness'
New-Item -ItemType Directory -Force -Path $harnessDir | Out-Null
$harnessFile = Join-Path $harnessDir (Split-Path -Leaf $File)
Copy-Item $File $harnessFile -Force
$File = $harnessFile

Add-Type -AssemblyName Microsoft.VisualBasic

# Running instance: the single-instance plugin would swallow our launches.
# Never touch a process we did not start.
$existing = Get-Process -Name app -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -eq $Exe }
if ($existing) {
  Write-Host 'MD Reader is already running; close it before capturing startup frames'
  exit 2
}

$win32Code = @'
using System;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Collections.Generic;
public static class Win32 {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr hwnd, int nIndex);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT pt);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
  [DllImport("user32.dll")] public static extern bool GetLayeredWindowAttributes(IntPtr hwnd, out uint crKey, out byte bAlpha, out uint dwFlags);
  // OS-visible but layered at 0% alpha is still invisible to the user.
  public static bool UserVisible(IntPtr hwnd) {
    if (!IsWindowVisible(hwnd)) return false;
    uint key, flags; byte alpha;
    if (GetLayeredWindowAttributes(hwnd, out key, out alpha, out flags) && (flags & 2u) != 0u && alpha == 0) return false;
    return true;
  }
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
  [DllImport("winmm.dll")] public static extern uint timeBeginPeriod(uint uPeriod);
  [DllImport("winmm.dll")] public static extern uint timeEndPeriod(uint uPeriod);
  [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hwndParent, EnumWindowsProc lpEnumFunc, IntPtr lParam);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr hwnd, System.Text.StringBuilder lpClassName, int nMaxCount);
  [DllImport("user32.dll")] public static extern bool GetClientRect(IntPtr hwnd, out RECT lpRect);
  [DllImport("user32.dll")] public static extern bool ClientToScreen(IntPtr hwnd, ref POINT lpPoint);
  public delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT {
    public int Left; public int Top; public int Right; public int Bottom;
    public int W { get { return Right - Left; } }
    public int H { get { return Bottom - Top; } }
  }
  public static IntPtr FindMainWindowOfPid(uint pid) {
    IntPtr best = IntPtr.Zero;
    long bestArea = 0;
    EnumWindowsProc cb = (hwnd, l) => {
      uint wpid;
      GetWindowThreadProcessId(hwnd, out wpid);
      if (wpid == pid && (GetWindowLong(hwnd, -20) & 0x80) == 0) {
        RECT r;
        GetWindowRect(hwnd, out r);
        long area = (long)r.W * r.H;
        if (r.W > 100 && r.H > 100 && area > bestArea) { bestArea = area; best = hwnd; }
      }
      return true;
    };
    EnumWindows(cb, IntPtr.Zero);
    return best;
  }
  public static double DiffPct(Bitmap a, Bitmap b, int threshold) {
    if (a.Width != b.Width || a.Height != b.Height) return -1.0;
    Rectangle ra = new Rectangle(0, 0, a.Width, a.Height);
    Rectangle rb = new Rectangle(0, 0, b.Width, b.Height);
    BitmapData da = a.LockBits(ra, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
    BitmapData db = b.LockBits(rb, ImageLockMode.ReadOnly, PixelFormat.Format32bppArgb);
    try {
      int w = a.Width, h = a.Height, strideA = da.Stride, strideB = db.Stride;
      byte[] ba = new byte[strideA * h];
      byte[] bb = new byte[strideB * h];
      Marshal.Copy(da.Scan0, ba, 0, ba.Length);
      Marshal.Copy(db.Scan0, bb, 0, bb.Length);
      long diff = 0, total = 0;
      for (int y = 0; y < h; y += 4) {
        for (int x = 0; x < w; x += 4) {
          int ia = y * strideA + x * 4, ib = y * strideB + x * 4;
          int d = Math.Abs(ba[ia] - bb[ib]) + Math.Abs(ba[ia + 1] - bb[ib + 1]) + Math.Abs(ba[ia + 2] - bb[ib + 2]);
          if (d > threshold) diff++;
          total++;
        }
      }
      return 100.0 * diff / total;
    } finally { a.UnlockBits(da); b.UnlockBits(db); }
  }
}
'@
Add-Type -TypeDefinition $win32Code -ReferencedAssemblies 'System.Drawing'
Add-Type -AssemblyName System.Drawing

# Per-monitor v2, before any Win32 call
[void][Win32]::SetProcessDpiAwarenessContext([IntPtr](-4))
[void][Win32]::timeBeginPeriod(1)

$HWND_TOPMOST = [IntPtr](-1)
$SWP_NOMOVE = 0x2
$SWP_NOSIZE = 0x1
$SWP_NOACTIVATE = 0x10
$DWMWA_EXTENDED_FRAME_BOUNDS = 9
$GA_ROOT = 2

# The app picks its window-state file from MDR_SESSION_KEY
# (.window-state.<key>.json), so harness runs never read or write the user's
# own .window-state.json. Track the per-key file here.
$stateName = if ($SessionKey -ne '') { ".window-state.$SessionKey.json" } else { '.window-state.json' }
$stateFile = Join-Path $env:APPDATA "$Identifier\$stateName"
$stateBackup = Join-Path $labelDir 'window-state.backup.json'
$stateExistedBefore = Test-Path $stateFile
$stateHashBefore = 'absent'
if ($stateExistedBefore) {
  Copy-Item $stateFile $stateBackup -Force
  $stateHashBefore = (Get-FileHash $stateFile -Algorithm SHA256).Hash
}
Write-Host "window-state ($stateName) hash before: $stateHashBefore"

# -Maximized seeds the harness state so the restored window was last closed
# maximized — this exercises the deferred-maximize restore path.
if ($Maximized) {
  $seed = @'
{"main":{"width":1250,"height":875,"x":-9,"y":-9,"prev_x":504,"prev_y":344,"maximized":true,"visible":true,"decorated":false,"fullscreen":false}}
'@
  # ASCII: Set-Content UTF8 in Windows PowerShell writes a BOM, which
  # serde_json rejects — the restore would silently fall back to defaults.
  [System.IO.File]::WriteAllText($stateFile, $seed)
  Write-Host 'seeded maximized window state'
}

function Get-FrameBounds([IntPtr]$hwnd) {
  $rect = New-Object 'Win32+RECT'
  $hr = [Win32]::DwmGetWindowAttribute($hwnd, $DWMWA_EXTENDED_FRAME_BOUNDS, [ref]$rect, [System.Runtime.InteropServices.Marshal]::SizeOf([type][Win32+RECT]))
  if ($hr -ne 0 -or $rect.W -le 0 -or $rect.H -le 0) { return $null }
  return $rect
}

function Test-Occluded([IntPtr]$hwnd, $rect) {
  $bw = $rect.W; $bh = $rect.H
  $points = @(
    @{ X = $rect.Left + [int]($bw / 2); Y = $rect.Top + [int]($bh / 2) },
    @{ X = $rect.Left + 20; Y = $rect.Top + 20 },
    @{ X = $rect.Right - 20; Y = $rect.Top + 20 },
    @{ X = $rect.Left + 20; Y = $rect.Bottom - 20 },
    @{ X = $rect.Right - 20; Y = $rect.Bottom - 20 }
  )
  foreach ($p in $points) {
    $pt = New-Object 'Win32+POINT'
    $pt.X = $p.X; $pt.Y = $p.Y
    $root = [Win32]::GetAncestor([Win32]::WindowFromPoint($pt), $GA_ROOT)
    if ($root -ne $hwnd) { return $true }
  }
  return $false
}

function Capture-Frame([IntPtr]$hwnd) {
  $rect = Get-FrameBounds $hwnd
  if ($null -eq $rect) { return $null }
  $occ = Test-Occluded $hwnd $rect
  $bmp = New-Object System.Drawing.Bitmap $rect.W, $rect.H, ([System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
  $g = [System.Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
  $g.Dispose()
  return @{ Rect = $rect; Bmp = $bmp; Occluded = $occ }
}

# The WRY_WEBVIEW child must fill the top-level client area; a deferred
# maximize used to leave it sized to the maximized layout while the frame
# showed the restored rectangle.
function Get-WebviewChildInfo([IntPtr]$top) {
  $found = [IntPtr]::Zero
  $foundClass = ''
  $cb = {
    param([IntPtr]$h, [IntPtr]$l)
    $sb = New-Object System.Text.StringBuilder 128
    [void][Win32]::GetClassName($h, $sb, 128)
    if ($sb.ToString() -like 'WRY_WEBVIEW*' -or $sb.ToString() -like 'Chrome_*') {
      $script:foundChild = $h; $script:foundClass = $sb.ToString(); return $false
    }
    return $true
  }
  $script:foundChild = [IntPtr]::Zero
  $script:foundClass = ''
  [void][Win32]::EnumChildWindows($top, $cb, [IntPtr]::Zero)
  if ($script:foundChild -eq [IntPtr]::Zero) { return $null }
  $wr = New-Object 'Win32+RECT'
  [void][Win32]::GetWindowRect($script:foundChild, [ref]$wr)
  return @{ hwnd = $script:foundChild; cls = $script:foundClass; w = $wr.W; h = $wr.H }
}

function Get-TopClientSize([IntPtr]$top) {
  $cr = New-Object 'Win32+RECT'
  [void][Win32]::GetClientRect($top, [ref]$cr)
  return @{ w = $cr.W; h = $cr.H }
}

# msedgewebview2.exe processes whose ancestor chain reaches our app pid, with
# their command lines. The browser-process command line carries
# --disable-features, which must keep wry's SmartScreen-privacy defaults.
function Get-WebView2CmdLines([int]$ownerPid) {
  $all = Get-CimInstance Win32_Process
  $parent = @{}
  foreach ($p in $all) { $parent[[int]$p.ProcessId] = [int]$p.ParentProcessId }
  $lines = @()
  foreach ($p in $all) {
    if ($p.Name -ne 'msedgewebview2.exe') { continue }
    $cur = [int]$p.ProcessId
    $hit = $false
    while ($parent.ContainsKey($cur)) {
      $cur = $parent[$cur]
      if ($cur -eq $ownerPid) { $hit = $true; break }
    }
    if ($hit) { $lines += $p.CommandLine }
  }
  return $lines
}

$procs = @()
$summaries = @()

try {
  for ($n = 1; $n -le $Launches; $n++) {
    $launchDir = Join-Path $labelDir ("launch-" + $n)
    New-Item -ItemType Directory -Force -Path $launchDir | Out-Null
    $log = Join-Path $launchDir 'perf.log'
    Set-Content $log '' -Encoding ASCII

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Exe
    $psi.Arguments = '"' + $File + '"'
    $psi.UseShellExecute = $false
    $psi.WorkingDirectory = $repo
    $psi.EnvironmentVariables['MDR_PERF_LOG'] = $log
    $psi.EnvironmentVariables['MDR_NO_FOCUS'] = '1'
    $psi.EnvironmentVariables['MDR_SESSION_KEY'] = $SessionKey

    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $proc = [System.Diagnostics.Process]::Start($psi)
    $procs += $proc

    # find the hwnd while it may still be hidden
    $hwnd = [IntPtr]::Zero
    while ($sw.ElapsedMilliseconds -lt 15000) {
      $proc.Refresh()
      if ($proc.HasExited) { break }
      $hwnd = [Win32]::FindMainWindowOfPid([uint32]$proc.Id)
      if ($hwnd -ne [IntPtr]::Zero) { break }
      [System.Threading.Thread]::Sleep(1)
    }
    if ($hwnd -eq [IntPtr]::Zero) {
      Write-Host "launch-$n`: no window handle found"
      Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
      $summaries += [ordered]@{ launch = $n; firstVisibleMs = $null; error = 'no hwnd' }
      continue
    }
    $hwndMs = $sw.ElapsedMilliseconds
    [void][Win32]::SetWindowPos($hwnd, $HWND_TOPMOST, 0, 0, 0, 0, ($SWP_NOMOVE -bor $SWP_NOSIZE -bor $SWP_NOACTIVATE))

    # poll visibility
    $firstVisibleMs = $null
    while ($sw.ElapsedMilliseconds -lt 30000) {
      $proc.Refresh()
      if ($proc.HasExited) { break }
      if ([Win32]::UserVisible($hwnd)) { $firstVisibleMs = $sw.ElapsedMilliseconds; break }
      [void][Win32]::SetWindowPos($hwnd, $HWND_TOPMOST, 0, 0, 0, 0, ($SWP_NOMOVE -bor $SWP_NOSIZE -bor $SWP_NOACTIVATE))
      [System.Threading.Thread]::Sleep(2)
    }
    if ($null -eq $firstVisibleMs) {
      Write-Host "launch-$n`: window never became visible"
      Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
      $summaries += [ordered]@{ launch = $n; firstVisibleMs = $null; error = 'never visible' }
      continue
    }

    # re-assert TOPMOST now that the window is shown (z-order can be lost while hidden)
    [void][Win32]::SetWindowPos($hwnd, $HWND_TOPMOST, 0, 0, 0, 0, ($SWP_NOMOVE -bor $SWP_NOSIZE -bor $SWP_NOACTIVATE))

    # 12 frames back to back from first visibility
    $frames = @()
    for ($i = 0; $i -lt $FrameCount; $i++) {
      $t = $sw.ElapsedMilliseconds
      $cap = Capture-Frame $hwnd
      if ($null -eq $cap) {
        $frames += [ordered]@{ index = $i; t = $t; bounds = $null; occluded = $true }
      } else {
        $png = Join-Path $launchDir ("frame-" + ('{0:d2}' -f $i) + '.png')
        $cap.Bmp.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)
        $frames += [ordered]@{
          index = $i; t = $t; occluded = $cap.Occluded; bmp = $cap.Bmp
          bounds = [ordered]@{ x = $cap.Rect.Left; y = $cap.Rect.Top; w = $cap.Rect.W; h = $cap.Rect.H }
        }
      }
    }

    # final reference frame at +1500ms after first visibility
    while ($sw.ElapsedMilliseconds -lt ($firstVisibleMs + $FinalDelayMs)) {
      [System.Threading.Thread]::Sleep(5)
    }
    $finalT = $sw.ElapsedMilliseconds
    $finalCap = Capture-Frame $hwnd
    $finalPath = Join-Path $launchDir 'final.png'
    if ($null -ne $finalCap) {
      $finalCap.Bmp.Save($finalPath, [System.Drawing.Imaging.ImageFormat]::Png)
    }

    # per-frame metrics vs final
    $frameRows = @()
    foreach ($f in $frames) {
      $row = [ordered]@{
        index = $f.index; t = $f.t; bounds = $f.bounds; occluded = $f.occluded
        samePosition = $null; diffPct = $null
      }
      if (-not $f.occluded -and $null -ne $f.bounds -and $null -ne $finalCap) {
        $row.samePosition = (
          $f.bounds.x -eq $finalCap.Rect.Left -and $f.bounds.y -eq $finalCap.Rect.Top -and
          $f.bounds.w -eq $finalCap.Rect.W -and $f.bounds.h -eq $finalCap.Rect.H
        )
        $d = [Win32]::DiffPct($f.bmp, $finalCap.Bmp, $DiffThreshold)
        if ($d -ge 0) { $row.diffPct = [Math]::Round($d, 2) }
      }
      if ($f.Contains('bmp')) { $f.bmp.Dispose() }
      $frameRows += $row
    }
    if ($null -ne $finalCap) { $finalCap.Bmp.Dispose() }

    $firstClean = $null
    foreach ($r in $frameRows) {
      if ($null -ne $r.diffPct -and $r.diffPct -lt 2) { $firstClean = $r.index; break }
    }

    # WebView2 browser args evidence: --disable-features must keep
    # msSmartScreenProtection (wry's privacy default).
    $wvLines = Get-WebView2CmdLines $proc.Id
    $disableFeatures = $null
    foreach ($l in $wvLines) {
      if ($l -match '--disable-features=([^"'']+?)(?=\s+--|\s*$)') {
        $disableFeatures = $Matches[1]
        break
      }
    }

    # WRY_WEBVIEW child must cover the whole top-level client area.
    $topClient = Get-TopClientSize $hwnd
    $wvChild = Get-WebviewChildInfo $hwnd
    $wvMatch = $null
    if ($null -ne $wvChild) {
      $wvMatch = ($wvChild.w -eq $topClient.w -and $wvChild.h -eq $topClient.h)
    }

    $frame0 = $frameRows[0]
    $summary = [ordered]@{
      launch = $n
      hwndMs = $hwndMs
      firstVisibleMs = $firstVisibleMs
      frame0 = [ordered]@{ samePosition = $frame0.samePosition; diffPct = $frame0.diffPct; occluded = $frame0.occluded }
      firstCleanFrame = $firstClean
      finalT = $finalT
      webview2Count = $wvLines.Count
      disableFeatures = $disableFeatures
      topClient = $topClient
      webviewChild = $wvChild
      webviewMatchesClient = $wvMatch
    }
    $summaries += $summary
    Write-Host ("launch-{0}: hwnd={1}ms firstVisible={2}ms frame0 pos={3} diff={4} firstClean={5}" -f
      $n, $hwndMs, $firstVisibleMs, $frame0.samePosition, $frame0.diffPct, $firstClean)
    Write-Host ("  webview2={0} disable-features={1}" -f $wvLines.Count, $disableFeatures)
    Write-Host ("  topClient={0}x{1} webview={2}x{3} match={4}" -f
      $topClient.w, $topClient.h, $(if ($wvChild) { $wvChild.w } else { 0 }),
      $(if ($wvChild) { $wvChild.h } else { 0 }), $wvMatch)

    @{ frames = $frameRows; summary = $summary } | ConvertTo-Json -Depth 6 |
      Set-Content (Join-Path $launchDir 'frames.json') -Encoding UTF8

    # Graceful close: a forced kill loses the app's own state writes.
    $null = $proc.CloseMainWindow()
    if (-not $proc.WaitForExit(10000)) {
      Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
    }
  }
} finally {
  foreach ($p in $procs) {
    if (-not $p.HasExited) {
      $null = $p.CloseMainWindow()
      if (-not $p.WaitForExit(5000)) {
        Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
      }
    }
  }
  [void][Win32]::timeEndPeriod(1)

  if ($stateExistedBefore -and (Test-Path $stateBackup)) {
    Copy-Item $stateBackup $stateFile -Force
  } elseif (-not $stateExistedBefore -and (Test-Path $stateFile)) {
    # the file did not exist before the run - recycle whatever the app wrote
    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(
      $stateFile,
      [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
      [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)
    Write-Host 'window-state file was absent before the run; moved the new file to the Recycle Bin'
  }
  $stateHashAfter = 'absent'
  if (Test-Path $stateFile) {
    $stateHashAfter = (Get-FileHash $stateFile -Algorithm SHA256).Hash
  }
  Write-Host "window-state hash after: $stateHashAfter"
  $summaries | ConvertTo-Json -Depth 6 | Set-Content (Join-Path $labelDir 'summary.json') -Encoding UTF8
  Write-Host "summary.json written to $labelDir"
}
