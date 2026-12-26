# The reload loader as a small click-through window over an app that mods cannot draw in (Windows only).
# cache-saver writes a file per session while a cold cache reloads. The loader shows only while that session's
# thread is the one open in the app, and the app is in front. It reads those files, the app window's position and
# the open thread's address. It sends nothing anywhere.
#
#   -Demo 8     show it for 8 seconds, to check the look and place
#   -Place      drag it where you want it; double-click saves the place and closes
param([string]$App = 'T3 Code*', [int]$Demo = 0, [switch]$Place)

$ErrorActionPreference = 'Stop'
$home_ = Join-Path $env:LOCALAPPDATA 'cache-saver'
$signals = Join-Path $home_ 'loading'
$config = Join-Path $home_ 'overlay.json'
New-Item -ItemType Directory -Force $signals | Out-Null

$mutex = $null
if (-not $Demo -and -not $Place) {
  $mine = $false
  $mutex = New-Object Threading.Mutex($true, 'cache-saver-overlay', [ref]$mine)
  if (-not $mine) { exit }
}

Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase, UIAutomationClient, UIAutomationTypes
Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Win {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect r);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern int SetWindowLong(IntPtr h, int i, int v);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr h);
}
'@
[void][Win]::SetProcessDPIAware()

# Distances in 96-dpi pixels: across from the window's middle, and up from its bottom edge to the loader's bottom.
$dx = 0; $dy = 150
if (Test-Path $config) {
  try { $saved = Get-Content $config -Raw | ConvertFrom-Json; $dx = [int]$saved.dx; $dy = [int]$saved.dy } catch {}
}

[xml]$xaml = @'
<Window xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
        WindowStyle="None" AllowsTransparency="True" Background="Transparent" Topmost="True"
        ShowInTaskbar="False" ShowActivated="False" SizeToContent="WidthAndHeight" ResizeMode="NoResize">
  <Border Background="#F2161616" BorderBrush="#22FFFFFF" BorderThickness="1" CornerRadius="8" Padding="10,6">
    <Border.LayoutTransform><ScaleTransform ScaleX="0.72" ScaleY="0.72"/></Border.LayoutTransform>
    <Canvas Name="C" Width="232" Height="28"/>
  </Border>
</Window>
'@
$window = [Windows.Markup.XamlReader]::Load((New-Object System.Xml.XmlNodeReader $xaml))
$canvas = $window.FindName('C')

function New-Brush($hex) { [Windows.Media.BrushConverter]::new().ConvertFromString($hex) }
$orange = New-Brush '#D97757'
$yellow = New-Brush '#E5B83B'
$grey = New-Brush '#8A8984'

# The critter's cells, drawn as squares: '1' is filled. Each character cell is 2 by 2 of them.
$head = '1100110011', '1111111111'
$legs = @(('1010001010', '0000000000'), ('0100001000', '0100001000'))

function Add-Block($x, $y, $w, $h, $brush) {
  $r = New-Object Windows.Shapes.Rectangle
  $r.Width = $w; $r.Height = $h; $r.Fill = $brush
  [Windows.Controls.Canvas]::SetLeft($r, $x); [Windows.Controls.Canvas]::SetTop($r, $y)
  [void]$canvas.Children.Add($r)
  $r
}
function Add-Pixels($rows, $top) {
  for ($y = 0; $y -lt $rows.Count; $y++) {
    for ($x = 0; $x -lt $rows[$y].Length; $x++) {
      if ($rows[$y][$x] -eq '1') { Add-Block ($x * 3) ($top + $y * 6) 3 6 $orange }
    }
  }
}
function Add-Label($left, $brush) {
  $t = New-Object Windows.Controls.TextBlock
  $t.FontFamily = 'Segoe UI'; $t.FontSize = 11.5; $t.Foreground = $brush
  [Windows.Controls.Canvas]::SetLeft($t, $left); [Windows.Controls.Canvas]::SetTop($t, -2)
  [void]$canvas.Children.Add($t)
  $t
}

[void](Add-Pixels $head 0)
$legShapes = @(@(Add-Pixels $legs[0] 14), @(Add-Pixels $legs[1] 14))
$title = Add-Label 40 $yellow; $title.Text = 'reloading cache'
$detail = Add-Label 132 $grey
$cells = for ($i = 0; $i -lt 16; $i++) {
  $p = New-Object Windows.Shapes.Polygon
  $x = 40 + $i * 9
  $p.Points = [Windows.Media.PointCollection]::Parse("$($x + 2),18 $($x + 8),18 $($x + 6),26 $x,26")
  $p.Stroke = $orange; $p.StrokeThickness = 1
  [void]$canvas.Children.Add($p)
  $p
}

function Get-Signals {
  $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
  foreach ($file in [IO.Directory]::GetFiles($signals, '*.json')) {
    try {
      $s = [IO.File]::ReadAllText($file) | ConvertFrom-Json
      # A session that died mid-reload leaves its file behind.
      if ($now - $s.since -lt 180000) { $s } else { Remove-Item $file -Force }
    } catch {}
  }
}
# T3 Code's page address ends in the id of the open thread.
$script:page = $null
$script:pageOf = [IntPtr]::Zero
function Get-OpenThread($h) {
  try {
    if ($script:pageOf -ne $h -or -not $script:page) {
      $root = [Windows.Automation.AutomationElement]::FromHandle($h)
      $isPage = New-Object Windows.Automation.PropertyCondition([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Document)
      $script:page = $root.FindFirst([Windows.Automation.TreeScope]::Descendants, $isPage)
      $script:pageOf = $h
    }
    $address = $script:page.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).Current.Value
    ($address -split '[/?]' | Where-Object { $_ })[-1]
  } catch { $script:page = $null }
}
function Get-AppWindow {
  $h = [Win]::GetForegroundWindow()
  if ($h -eq [IntPtr]::Zero -or [Win]::IsIconic($h)) { return }
  $id = [uint32]0
  [void][Win]::GetWindowThreadProcessId($h, [ref]$id)
  $p = Get-Process -Id $id -ErrorAction SilentlyContinue
  if ($p -and $p.ProcessName -like $App) { return $h }
}
function Find-AppWindow {
  Get-Process | Where-Object { $_.ProcessName -like $App -and $_.MainWindowHandle -ne 0 } | Select-Object -First 1 -ExpandProperty MainWindowHandle
}

$script:frame = 0
$script:since = 0
$script:gone = 0
$helper = New-Object Windows.Interop.WindowInteropHelper $window
[void]$helper.EnsureHandle()
$me = $helper.Handle
# Layered, never focused, off the taskbar and Alt+Tab; clicks pass through unless it is being placed.
$style = [Win]::GetWindowLong($me, -20) -bor 0x80000 -bor 0x08000000 -bor 0x80
if (-not $Place) { $style = $style -bor 0x20 }
[void][Win]::SetWindowLong($me, -20, $style)

function Set-Place($h) {
  $r = New-Object Win+Rect
  [void][Win]::GetWindowRect($h, [ref]$r)
  $k = [Win]::GetDpiForWindow($h) / 96.0
  $w = [int]($window.ActualWidth * $k); $ht = [int]($window.ActualHeight * $k)
  $x = [int](($r.Left + $r.Right) / 2 + $dx * $k - $w / 2)
  $y = [int]($r.Bottom - $dy * $k - $ht)
  [void][Win]::SetWindowPos($me, [IntPtr](-1), $x, $y, 0, 0, 0x0011)
}

# Shown unseen first, so it never flashes at Windows' default spot before it is moved.
function Show-At($h) {
  if (-not $window.IsVisible) { $window.Opacity = 0; $window.Show() }
  Set-Place $h
  $window.Opacity = 1
}

function Update-Art($tokens, $elapsed) {
  $script:frame++
  for ($i = 0; $i -lt 2; $i++) {
    $visible = if ($script:frame % 2 -eq $i) { 'Visible' } else { 'Hidden' }
    foreach ($shape in $legShapes[$i]) { $shape.Visibility = $visible }
  }
  $filled = $script:frame % 16
  for ($i = 0; $i -lt 16; $i++) { $cells[$i].Fill = if ($i -le $filled) { $orange } else { $null } }
  $size = if ($tokens -ge 1000) { "$([int][Math]::Round($tokens / 1000))k tokens, " } elseif ($tokens) { "$tokens tokens, " } else { '' }
  $detail.Text = "$size$([int][Math]::Floor($elapsed / 1000))s"
}

$timer = New-Object Windows.Threading.DispatcherTimer
$timer.Interval = [TimeSpan]::FromMilliseconds(160)
$timer.Add_Tick({
  try {
    $now = [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()
    if ($Demo -or $Place) {
      if (-not $script:since) { $script:since = $now }
      if ($Demo -and $now - $script:since -gt $Demo * 1000) { $window.Close(); return }
      Update-Art 124000 ($now - $script:since)
      # A demo keeps to the app too: never over another program.
      if ($Demo) {
        $target = Get-AppWindow
        if ($target) { Show-At $target } elseif ($window.IsVisible) { $window.Hide() }
      }
      return
    }
    $signal = $null
    $live = @(Get-Signals)
    $target = if ($live.Count) { Get-AppWindow }
    if ($target) {
      $open = Get-OpenThread $target
      if ($open) { $signal = $live | Where-Object { $_.thread -eq $open } | Select-Object -First 1 }
    }
    if ($signal) {
      Update-Art $signal.tokens ($now - $signal.since)
      Show-At $target
    } elseif ($window.IsVisible) {
      $window.Hide()
    }
    # Leave once the app has been closed for a minute.
    $script:gone++
    if ($script:gone % 375 -eq 0) {
      if (Find-AppWindow) { $script:gone = 0 } else { $window.Close() }
    }
  } catch {}
})
$window.Add_Closed({ $timer.Stop(); $window.Dispatcher.InvokeShutdown() })

if ($Demo -or $Place) {
  $target = Find-AppWindow
  if (-not $target) { Write-Error "No window matching '$App' is open." }
  if ($Place) {
    $window.Show()
    Set-Place $target
    $window.Add_MouseLeftButtonDown({ param($s, $e)
      if ($e.ClickCount -ge 2) {
        $r = New-Object Win+Rect; $o = New-Object Win+Rect
        [void][Win]::GetWindowRect($target, [ref]$r); [void][Win]::GetWindowRect($me, [ref]$o)
        $k = [Win]::GetDpiForWindow($target) / 96.0
        @{ dx = [int]((($o.Left + $o.Right) / 2 - ($r.Left + $r.Right) / 2) / $k); dy = [int](($r.Bottom - $o.Bottom) / $k) } |
          ConvertTo-Json -Compress | Set-Content -Encoding ascii $config
        $window.Close()
      } else { $window.DragMove() }
    })
  }
}
$timer.Start()
[Windows.Threading.Dispatcher]::Run()
if ($mutex) { $mutex.ReleaseMutex() }
