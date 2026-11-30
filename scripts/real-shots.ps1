param(
  [string]$Exe = "src-tauri\target\release\app.exe",
  [string]$OutDir = "work\real-shots"
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
if (-not [IO.Path]::IsPathRooted($Exe)) { $Exe = Join-Path $repo $Exe }
if (-not [IO.Path]::IsPathRooted($OutDir)) { $OutDir = Join-Path $repo $OutDir }
$Exe = [IO.Path]::GetFullPath($Exe)
$OutDir = [IO.Path]::GetFullPath($OutDir)
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

Add-Type -AssemblyName Microsoft.VisualBasic

# Running instance: the single-instance plugin would swallow our launches.
# Never touch a process we did not start.
$existing = Get-Process -Name app -ErrorAction SilentlyContinue |
  Where-Object { $_.Path -eq $Exe }
if ($existing) {
  Write-Host 'MD Reader 正在运行，请先关闭后再截图'
  exit 2
}

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Win32 {
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(POINT pt);
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hwnd, uint gaFlags);
  [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X; public int Y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }
}
'@
Add-Type -AssemblyName System.Drawing

# Per-monitor v2, before any Win32 call
[void][Win32]::SetProcessDpiAwarenessContext([IntPtr](-4))

$HWND_TOPMOST = [IntPtr](-1)
$SWP_SHOWWINDOW = 0x40
$SWP_NOMOVE = 0x2
$SWP_NOSIZE = 0x1
$SW_MAXIMIZE = 3
$DWMWA_EXTENDED_FRAME_BOUNDS = 9
$GA_ROOT = 2

$stateFile = Join-Path $env:APPDATA 'local.mdreader.app\.window-state.json'
$stateBackup = Join-Path $OutDir 'window-state.backup.json'
$stateExistedBefore = Test-Path $stateFile
$stateHashBefore = 'absent'
if ($stateExistedBefore) {
  Copy-Item $stateFile $stateBackup -Force
  $stateHashBefore = (Get-FileHash $stateFile -Algorithm SHA256).Hash
}
Write-Host "window-state hash before: $stateHashBefore"

# Open copies in work/harness, never the repo fixtures themselves.
$harnessDir = Join-Path $repo 'work\harness'
New-Item -ItemType Directory -Force -Path $harnessDir | Out-Null
$harnessFile = Join-Path $harnessDir 'showcase.md'
Copy-Item (Join-Path $repo 'tests\fixtures\showcase.md') $harnessFile -Force
$harnessFile2 = Join-Path $harnessDir 'code.md'
Copy-Item (Join-Path $repo 'tests\fixtures\code.md') $harnessFile2 -Force

$results = @()
$procs = @()

$shots = @(
  @{ Name = 'dark-doc';        File = $harnessFile; Theme = 'dark';  Sidebar = 'open';      Max = $false },
  @{ Name = 'light-doc';       File = $harnessFile; Theme = 'light'; Sidebar = 'open';      Max = $false },
  @{ Name = 'dark-collapsed';  File = $harnessFile; Theme = 'dark';  Sidebar = 'collapsed'; Max = $false },
  @{ Name = 'light-collapsed'; File = $harnessFile; Theme = 'light'; Sidebar = 'collapsed'; Max = $false },
  @{ Name = 'dark-max';        File = $harnessFile; Theme = 'dark';  Sidebar = 'open';      Max = $true  },
  @{ Name = 'dark-switched';   File = $harnessFile; SecondFile = $harnessFile2; Theme = 'dark'; Sidebar = 'open'; Max = $false },
  @{ Name = 'light-empty';     File = $null;        Theme = 'light'; Sidebar = 'open';      Max = $false }
)

function Close-App([System.Diagnostics.Process]$proc) {
  if ($null -eq $proc -or $proc.HasExited) { return }
  $proc.CloseMainWindow() | Out-Null
  if (-not $proc.WaitForExit(5000)) {
    Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
  }
}

function Wait-PerfMark([string]$log, [int]$timeoutMs) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $timeoutMs) {
    if (Test-Path $log) {
      try {
        foreach ($line in (Get-Content $log -ErrorAction Stop)) {
          if ($line -match '^(doc|empty)\t') { return $true }
        }
      } catch {}
    }
    Start-Sleep -Milliseconds 100
  }
  return $false
}

function Save-CropX4([System.Drawing.Bitmap]$src, [int]$x, [int]$y, [int]$w, [int]$h, [string]$path) {
  $dst = New-Object System.Drawing.Bitmap ($w * 4), ($h * 4)
  $g = [System.Drawing.Graphics]::FromImage($dst)
  $g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::NearestNeighbor
  $g.PixelOffsetMode = [System.Drawing.Drawing2D.PixelOffsetMode]::Half
  $g.DrawImage($src, (New-Object System.Drawing.Rectangle 0, 0, ($w * 4), ($h * 4)), (New-Object System.Drawing.Rectangle $x, $y, $w, $h), [System.Drawing.GraphicsUnit]::Pixel)
  $dst.Save($path, [System.Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose()
  $dst.Dispose()
}

try {
  foreach ($shot in $shots) {
    $log = Join-Path $OutDir ('perf-' + $shot.Name + '.log')
    Set-Content $log '' -Encoding ASCII

    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $Exe
    if ($shot.File) {
      $psi.Arguments = '"' + $shot.File + '"'
    }
    $psi.UseShellExecute = $false
    $psi.WorkingDirectory = $repo
    $psi.EnvironmentVariables['MDR_PERF_LOG'] = $log
    $psi.EnvironmentVariables['MDR_NO_FOCUS'] = '1'
    $psi.EnvironmentVariables['MDR_SESSION_KEY'] = 'harness'
    $psi.EnvironmentVariables['MDR_THEME'] = $shot.Theme
    $psi.EnvironmentVariables['MDR_SIDEBAR'] = $shot.Sidebar
    $proc = [System.Diagnostics.Process]::Start($psi)
    $procs += $proc

    $ok = Wait-PerfMark $log 20000
    if (-not $ok) {
      Write-Host "$($shot.Name): timed out waiting for perf mark"
      Close-App $proc
      $results += [ordered]@{ name = $shot.Name; dpiScale = $null; bounds = $null; foreground = $false; occluded = $true }
      continue
    }
    # a second launch with another file is forwarded by the single-instance
    # plugin to the running window, which opens it and switches to it
    if ($shot.SecondFile) {
      $psi2 = New-Object System.Diagnostics.ProcessStartInfo
      $psi2.FileName = $Exe
      $psi2.Arguments = '"' + $shot.SecondFile + '"'
      $psi2.UseShellExecute = $false
      $psi2.WorkingDirectory = $repo
      $psi2.EnvironmentVariables['MDR_NO_FOCUS'] = '1'
      $psi2.EnvironmentVariables['MDR_SESSION_KEY'] = 'harness'
      $proc2 = [System.Diagnostics.Process]::Start($psi2)
      $null = $proc2.WaitForExit(8000)
      if (-not $proc2.HasExited) { Stop-Process -Id $proc2.Id -Force -ErrorAction SilentlyContinue }
      Start-Sleep -Milliseconds 1200
    }
    Start-Sleep -Milliseconds 800

    # wait for a real main window handle
    $hwnd = [IntPtr]::Zero
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    while ($sw.ElapsedMilliseconds -lt 10000) {
      $proc.Refresh()
      $hwnd = $proc.MainWindowHandle
      if ($hwnd -ne [IntPtr]::Zero) { break }
      Start-Sleep -Milliseconds 100
    }
    if ($hwnd -eq [IntPtr]::Zero) {
      Write-Host "$($shot.Name): no main window handle"
      Close-App $proc
      $results += [ordered]@{ name = $shot.Name; dpiScale = $null; bounds = $null; foreground = $false; occluded = $true }
      continue
    }

    $scale = [Win32]::GetDpiForWindow($hwnd) / 96.0

    if ($shot.Max) {
      [void][Win32]::SetWindowPos($hwnd, $HWND_TOPMOST, 0, 0, 0, 0, $SWP_NOMOVE -bor $SWP_NOSIZE -bor $SWP_SHOWWINDOW)
      [void][Win32]::ShowWindow($hwnd, $SW_MAXIMIZE)
    } else {
      $w = [int][Math]::Round(1000 * $scale)
      $h = [int][Math]::Round(700 * $scale)
      # A window restored as maximized must leave that state first; resizing
      # it in place keeps the webview at the maximized layout size.
      [void][Win32]::ShowWindow($hwnd, 9)
      [void][Win32]::SetWindowPos($hwnd, $HWND_TOPMOST, 40, 40, $w, $h, $SWP_SHOWWINDOW)
    }
    Start-Sleep -Milliseconds 700

    $foreground = ([Win32]::GetForegroundWindow() -eq $hwnd)

    $rect = New-Object 'Win32+RECT'
    $hr = [Win32]::DwmGetWindowAttribute($hwnd, $DWMWA_EXTENDED_FRAME_BOUNDS, [ref]$rect, [System.Runtime.InteropServices.Marshal]::SizeOf([type][Win32+RECT]))
    if ($hr -ne 0) {
      Write-Host "$($shot.Name): DwmGetWindowAttribute failed ($hr)"
      Close-App $proc
      $results += [ordered]@{ name = $shot.Name; dpiScale = $scale; bounds = $null; foreground = $foreground; occluded = $true }
      continue
    }

    $bw = $rect.Right - $rect.Left
    $bh = $rect.Bottom - $rect.Top

    # privacy check: centre + four corners inset 20px must resolve to our window
    $points = @(
      @{ X = $rect.Left + [int]($bw / 2); Y = $rect.Top + [int]($bh / 2) },
      @{ X = $rect.Left + 20; Y = $rect.Top + 20 },
      @{ X = $rect.Right - 20; Y = $rect.Top + 20 },
      @{ X = $rect.Left + 20; Y = $rect.Bottom - 20 },
      @{ X = $rect.Right - 20; Y = $rect.Bottom - 20 }
    )
    $occluded = $false
    foreach ($p in $points) {
      $pt = New-Object 'Win32+POINT'
      $pt.X = $p.X
      $pt.Y = $p.Y
      $root = [Win32]::GetAncestor([Win32]::WindowFromPoint($pt), $GA_ROOT)
      if ($root -ne $hwnd) { $occluded = $true; break }
    }

    if ($occluded) {
      Write-Host "$($shot.Name): occluded, skipping capture"
      $results += [ordered]@{ name = $shot.Name; dpiScale = $scale; bounds = [ordered]@{ x = $rect.Left; y = $rect.Top; w = $bw; h = $bh }; foreground = $foreground; occluded = $true }
    } else {
      $bmp = New-Object System.Drawing.Bitmap $bw, $bh
      $g = [System.Drawing.Graphics]::FromImage($bmp)
      $g.CopyFromScreen($rect.Left, $rect.Top, 0, 0, $bmp.Size)
      $png = Join-Path $OutDir ($shot.Name + '.png')
      $bmp.Save($png, [System.Drawing.Imaging.ImageFormat]::Png)

      # crops in physical px (logical px * scale), upscaled 4x nearest-neighbour
      $capW = [int][Math]::Round((3 * 46 + 12) * $scale)
      $capH = [int][Math]::Round(40 * $scale)
      Save-CropX4 $bmp ($bw - $capW) 0 $capW $capH (Join-Path $OutDir ($shot.Name + '-caption-x4.png'))
      $togW = [int][Math]::Round(56 * $scale)
      Save-CropX4 $bmp 0 0 $togW $capH (Join-Path $OutDir ($shot.Name + '-toggle-x4.png'))

      $g.Dispose()
      $bmp.Dispose()
      Write-Host "$($shot.Name): saved $($bw)x$bh (scale $scale, fg=$foreground)"
      $results += [ordered]@{ name = $shot.Name; dpiScale = $scale; bounds = [ordered]@{ x = $rect.Left; y = $rect.Top; w = $bw; h = $bh }; foreground = $foreground; occluded = $false }
    }

    Close-App $proc
  }
} finally {
  foreach ($p in $procs) {
    Close-App $p
  }

  if ($stateExistedBefore -and (Test-Path $stateBackup)) {
    Copy-Item $stateBackup $stateFile -Force
  } elseif (-not $stateExistedBefore -and (Test-Path $stateFile)) {
    # the file did not exist before the run — recycle whatever the app wrote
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

  $results | ConvertTo-Json | Set-Content (Join-Path $OutDir 'shots.json') -Encoding UTF8
  Write-Host "shots.json written to $OutDir"
}
