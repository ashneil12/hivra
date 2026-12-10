/**
 * Persistent PowerShell/.NET STA worker script compiled ONCE per warm worker lifecycle.
 * Avoids ~2-3s per-call powershell.exe + csc.exe cold startup latency while supporting:
 * - Per-Monitor V2 DPI awareness
 * - Window enumeration (EnumWindows)
 * - UIA tree walking + Rung 1 Invoke/Toggle/Select/ValuePattern
 * - Rung 2 PostMessageW background input
 * - Rung 3 SetForegroundWindow + batched SendInput foreground input with UIPI diagnostics
 * - PrintWindow background capture with optional downscale, JPEG/PNG file save, and base64 output
 */
export function buildWindowsWarmWorkerScript() {
  return `
$ErrorActionPreference = "Stop"
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName System.Drawing
Add-Type -ReferencedAssemblies System.Drawing @"
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class HivraWinCua {
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder sb, int max);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool ScreenToClient(IntPtr hWnd, ref POINT lpPoint);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }
  public static IntPtr ScreenToClientLParam(IntPtr hwnd, int screenX, int screenY, int fallbackLx, int fallbackLy) {
    var pt = new POINT { X = screenX, Y = screenY };
    int cx = fallbackLx, cy = fallbackLy;
    if (ScreenToClient(hwnd, ref pt)) { cx = pt.X; cy = pt.Y; }
    return new IntPtr(((cy & 0xFFFF) << 16) | (cx & 0xFFFF));
  }
  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdc, uint flags);
  [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
  [DllImport("user32.dll", SetLastError = true)] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }

  [StructLayout(LayoutKind.Sequential)]
  public struct MOUSEINPUT {
    public int dx;
    public int dy;
    public uint mouseData;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct KEYBDINPUT {
    public ushort wVk;
    public ushort wScan;
    public uint dwFlags;
    public uint time;
    public UIntPtr dwExtraInfo;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct HARDWAREINPUT {
    public uint uMsg;
    public ushort wParamL;
    public ushort wParamH;
  }

  [StructLayout(LayoutKind.Explicit)]
  public struct INPUTUNION {
    [FieldOffset(0)] public MOUSEINPUT mi;
    [FieldOffset(0)] public KEYBDINPUT ki;
    [FieldOffset(0)] public HARDWAREINPUT hi;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct INPUT {
    public uint type;
    public INPUTUNION U;
  }

  public const uint INPUT_MOUSE = 0;
  public const uint INPUT_KEYBOARD = 1;
  public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
  public const uint KEYEVENTF_KEYUP = 0x0002;
  public const uint KEYEVENTF_UNICODE = 0x0004;
  public const uint MOUSEEVENTF_MOVE = 0x0001;
  public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
  public const uint MOUSEEVENTF_LEFTUP = 0x0004;
  public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
  public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
  public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
  public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;
  public const uint MOUSEEVENTF_WHEEL = 0x0800;
  public const uint MOUSEEVENTF_HWHEEL = 0x1000;
  public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
  public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

  public static void InitDpi() {
    try { SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {
      try { SetProcessDPIAware(); } catch {}
    }
  }

  public static List<Dictionary<string, object>> ListWindows(bool includeOffscreen) {
    var list = new List<Dictionary<string, object>>();
    IntPtr fg = GetForegroundWindow();
    int z = 0;
    EnumWindows((hwnd, _) => {
      if (!IsWindowVisible(hwnd)) return true;
      bool minimized = IsIconic(hwnd);
      if (minimized && !includeOffscreen) return true;
      RECT r;
      if (!GetWindowRect(hwnd, out r)) return true;
      int w = r.Right - r.Left, h = r.Bottom - r.Top;
      if (w < 40 || h < 40) return true;
      var sb = new StringBuilder(256);
      GetWindowTextW(hwnd, sb, sb.Capacity);
      string title = sb.ToString();
      uint pid;
      GetWindowThreadProcessId(hwnd, out pid);
      string procName = "Unknown";
      try { using (var proc = Process.GetProcessById((int)pid)) { procName = proc.ProcessName; } } catch {}
      list.Add(new Dictionary<string, object>{
        {"windowId", (long)hwnd},
        {"pid", (int)pid},
        {"bundleId", procName + ".exe"},
        {"appName", procName},
        {"title", title},
        {"x", r.Left}, {"y", r.Top}, {"width", w}, {"height", h},
        {"isOnScreen", !minimized},
        {"layer", 0}, {"zIndex", z++}, {"isActiveApp", hwnd == fg}
      });
      return true;
    }, IntPtr.Zero);
    return list;
  }

  public static bool IsExtendedVk(ushort vk) {
    return vk == 0x21 || vk == 0x22 || vk == 0x23 || vk == 0x24 ||
           vk == 0x25 || vk == 0x26 || vk == 0x27 || vk == 0x28 ||
           vk == 0x2D || vk == 0x2E || vk == 0x5B || vk == 0x5C;
  }

  public static void AbsCoords(int x, int y, out int ax, out int ay) {
    int vx = GetSystemMetrics(76);
    int vy = GetSystemMetrics(77);
    int vw = Math.Max(1, GetSystemMetrics(78));
    int vh = Math.Max(1, GetSystemMetrics(79));
    ax = (int)Math.Round(((double)(x - vx) * 65535.0) / Math.Max(1, vw - 1));
    ay = (int)Math.Round(((double)(y - vy) * 65535.0) / Math.Max(1, vh - 1));
    if (ax < 0) ax = 0; if (ax > 65535) ax = 65535;
    if (ay < 0) ay = 0; if (ay > 65535) ay = 65535;
  }

  public static uint SendInputsChecked(INPUT[] inputs) {
    if (inputs == null || inputs.Length == 0) return 1;
    return SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
  }

  public static INPUT MakeKey(ushort vk, bool up) {
    uint flags = (up ? KEYEVENTF_KEYUP : 0u) | (IsExtendedVk(vk) ? KEYEVENTF_EXTENDEDKEY : 0u);
    var inp = new INPUT();
    inp.type = INPUT_KEYBOARD;
    inp.U.ki = new KEYBDINPUT { wVk = vk, wScan = 0, dwFlags = flags, time = 0, dwExtraInfo = UIntPtr.Zero };
    return inp;
  }

  public static uint SendUnicodeText(string text) {
    if (string.IsNullOrEmpty(text)) return 1;
    uint total = 0;
    var batch = new List<INPUT>(128);
    for (int i = 0; i < text.Length; i++) {
      char ch = text[i];
      if (ch == '\\r') continue;
      if (ch == '\\n') {
        batch.Add(MakeKey(0x0D, false));
        batch.Add(MakeKey(0x0D, true));
      } else if (ch == '\\t') {
        batch.Add(MakeKey(0x09, false));
        batch.Add(MakeKey(0x09, true));
      } else {
        var dn = new INPUT { type = INPUT_KEYBOARD };
        dn.U.ki = new KEYBDINPUT { wVk = 0, wScan = (ushort)ch, dwFlags = KEYEVENTF_UNICODE, time = 0, dwExtraInfo = UIntPtr.Zero };
        var up = new INPUT { type = INPUT_KEYBOARD };
        up.U.ki = new KEYBDINPUT { wVk = 0, wScan = (ushort)ch, dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP, time = 0, dwExtraInfo = UIntPtr.Zero };
        batch.Add(dn);
        batch.Add(up);
      }
      if (batch.Count >= 128) {
        uint sent = SendInputsChecked(batch.ToArray());
        if (sent == 0) return 0;
        total += sent;
        batch.Clear();
        Thread.Sleep(4);
      }
    }
    if (batch.Count > 0) {
      uint sent = SendInputsChecked(batch.ToArray());
      if (sent == 0) return 0;
      total += sent;
    }
    return total;
  }

  public static uint SendMouseClick(int x, int y, string button, int count, ushort[] modVks) {
    int ax, ay;
    AbsCoords(x, y, out ax, out ay);
    uint dnFlag = button == "right" ? MOUSEEVENTF_RIGHTDOWN : (button == "middle" ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_LEFTDOWN);
    uint upFlag = button == "right" ? MOUSEEVENTF_RIGHTUP : (button == "middle" ? MOUSEEVENTF_MIDDLEUP : MOUSEEVENTF_LEFTUP);
    var prep = new List<INPUT>();
    var move = new INPUT { type = INPUT_MOUSE };
    move.U.mi = new MOUSEINPUT { dx = ax, dy = ay, dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK };
    prep.Add(move);
    if (modVks != null) {
      foreach (ushort mv in modVks) prep.Add(MakeKey(mv, false));
    }
    if (SendInputsChecked(prep.ToArray()) == 0) return 0;
    uint sent = 1;
    for (int i = 0; i < Math.Max(1, count); i++) {
      var dn = new INPUT { type = INPUT_MOUSE };
      dn.U.mi = new MOUSEINPUT { dx = ax, dy = ay, dwFlags = dnFlag | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK };
      var up = new INPUT { type = INPUT_MOUSE };
      up.U.mi = new MOUSEINPUT { dx = ax, dy = ay, dwFlags = upFlag | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK };
      if (SendInputsChecked(new INPUT[] { dn }) == 0) { sent = 0; break; }
      Thread.Sleep(18);
      if (SendInputsChecked(new INPUT[] { up }) == 0) { sent = 0; break; }
      if (i + 1 < count) Thread.Sleep(35);
    }
    if (modVks != null && modVks.Length > 0) {
      var rel = new List<INPUT>();
      for (int i = modVks.Length - 1; i >= 0; i--) rel.Add(MakeKey(modVks[i], true));
      SendInputsChecked(rel.ToArray());
    }
    return sent;
  }

  public static uint SendMouseDrag(int x1, int y1, int x2, int y2, int steps) {
    int n = Math.Max(2, steps);
    int ax1, ay1;
    AbsCoords(x1, y1, out ax1, out ay1);
    var start = new INPUT[] {
      new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dx = ax1, dy = ay1, dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK } } },
      new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dx = ax1, dy = ay1, dwFlags = MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK } } }
    };
    if (SendInputsChecked(start) == 0) return 0;
    uint moveStatus = 1;
    int lastX = x1, lastY = y1;
    try {
      for (int i = 1; i <= n; i++) {
        int cx = x1 + (int)Math.Round((double)(x2 - x1) * i / n);
        int cy = y1 + (int)Math.Round((double)(y2 - y1) * i / n);
        int ax, ay;
        AbsCoords(cx, cy, out ax, out ay);
        var mv = new INPUT[] {
          new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dx = ax, dy = ay, dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK } } }
        };
        if (SendInputsChecked(mv) == 0) { moveStatus = 0; break; }
        lastX = cx; lastY = cy;
        Thread.Sleep(10);
      }
    } finally {
      int ax2, ay2;
      AbsCoords(moveStatus != 0 ? x2 : lastX, moveStatus != 0 ? y2 : lastY, out ax2, out ay2);
      var end = new INPUT[] {
        new INPUT { type = INPUT_MOUSE, U = new INPUTUNION { mi = new MOUSEINPUT { dx = ax2, dy = ay2, dwFlags = MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK } } }
      };
      uint upSent = SendInputsChecked(end);
      if (upSent == 0) moveStatus = 0;
    }
    return moveStatus;
  }

  public static uint SendMouseWheel(int x, int y, int wheelY, int wheelX) {
    int ax, ay;
    AbsCoords(x, y, out ax, out ay);
    var list = new List<INPUT>();
    var mv = new INPUT { type = INPUT_MOUSE };
    mv.U.mi = new MOUSEINPUT { dx = ax, dy = ay, dwFlags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK };
    list.Add(mv);
    if (wheelY != 0) {
      var wy = new INPUT { type = INPUT_MOUSE };
      wy.U.mi = new MOUSEINPUT { mouseData = unchecked((uint)wheelY), dwFlags = MOUSEEVENTF_WHEEL };
      list.Add(wy);
    }
    if (wheelX != 0) {
      var wx = new INPUT { type = INPUT_MOUSE };
      wx.U.mi = new MOUSEINPUT { mouseData = unchecked((uint)wheelX), dwFlags = MOUSEEVENTF_HWHEEL };
      list.Add(wx);
    }
    return SendInputsChecked(list.ToArray());
  }

  public static uint SendKeyCombo(ushort vk, ushort[] modVks) {
    var list = new List<INPUT>();
    if (modVks != null) {
      foreach (ushort mv in modVks) list.Add(MakeKey(mv, false));
    }
    list.Add(MakeKey(vk, false));
    list.Add(MakeKey(vk, true));
    if (modVks != null) {
      for (int i = modVks.Length - 1; i >= 0; i--) list.Add(MakeKey(modVks[i], true));
    }
    return SendInputsChecked(list.ToArray());
  }

  public static Dictionary<string, object> CaptureWindow(IntPtr hwnd, int width, int height, int maxW, int maxH, string savePath, bool wantBase64) {
    int srcW = Math.Max(1, width);
    int srcH = Math.Max(1, height);
    Bitmap src = null;
    Bitmap dst = null;
    try {
      src = new Bitmap(srcW, srcH, PixelFormat.Format24bppRgb);
      using (var g = Graphics.FromImage(src)) {
        IntPtr hdc = g.GetHdc();
        try {
          if (!PrintWindow(hwnd, hdc, 2) && !PrintWindow(hwnd, hdc, 0)) {
            throw new Exception("PrintWindow failed for target window.");
          }
        } finally {
          g.ReleaseHdc(hdc);
        }
      }
      int outW = srcW, outH = srcH;
      if (maxW > 0 && outW > maxW) {
        outH = Math.Max(1, (int)Math.Round((double)outH * maxW / outW));
        outW = maxW;
      }
      if (maxH > 0 && outH > maxH) {
        outW = Math.Max(1, (int)Math.Round((double)outW * maxH / outH));
        outH = maxH;
      }
      Bitmap target = src;
      if (outW != srcW || outH != srcH) {
        dst = new Bitmap(outW, outH, PixelFormat.Format24bppRgb);
        using (var g2 = Graphics.FromImage(dst)) {
          g2.InterpolationMode = InterpolationMode.HighQualityBicubic;
          g2.DrawImage(src, 0, 0, outW, outH);
        }
        target = dst;
      }
      bool usePng = !string.IsNullOrEmpty(savePath) && savePath.EndsWith(".png", StringComparison.OrdinalIgnoreCase);
      byte[] bytes;
      using (var ms = new MemoryStream()) {
        if (usePng) {
          target.Save(ms, ImageFormat.Png);
        } else {
          ImageCodecInfo jpgCodec = null;
          foreach (var c in ImageCodecInfo.GetImageEncoders()) {
            if (c.FormatID == ImageFormat.Jpeg.Guid) { jpgCodec = c; break; }
          }
          if (jpgCodec != null) {
            using (var ep = new EncoderParameters(1)) {
              ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 72L);
              target.Save(ms, jpgCodec, ep);
            }
          } else {
            target.Save(ms, ImageFormat.Jpeg);
          }
        }
        bytes = ms.ToArray();
      }
      if (!string.IsNullOrEmpty(savePath)) {
        File.WriteAllBytes(savePath, bytes);
      }
      return new Dictionary<string, object>{
        {"width", outW},
        {"height", outH},
        {"screenshotPath", string.IsNullOrEmpty(savePath) ? null : savePath},
        {"screenshotBase64", wantBase64 ? Convert.ToBase64String(bytes) : null}
      };
    } finally {
      if (dst != null) dst.Dispose();
      if (src != null) src.Dispose();
    }
  }
}
"@
[HivraWinCua]::InitDpi()

function Find-UiaByRuntimeId($hwnd, [string]$targetRid) {
  if ([string]::IsNullOrEmpty($targetRid)) { return $null }
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
  if ($null -eq $root) { return $null }
  $q = New-Object System.Collections.Queue
  $q.Enqueue($root)
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  $seen = 0
  while ($q.Count -gt 0 -and $seen -lt 2500) {
    $cur = $q.Dequeue()
    $seen++
    try {
      if (($cur.GetRuntimeId() -join ".") -eq $targetRid) { return $cur }
      $c = $walker.GetFirstChild($cur)
      while ($null -ne $c) { $q.Enqueue($c); $c = $walker.GetNextSibling($c) }
    } catch {}
  }
  return $null
}

[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  $trimmed = $line.Trim()
  if (-not $trimmed) { continue }
  $reqId = 0
  try {
    $req = $trimmed | ConvertFrom-Json
    $reqId = [int]$req.id
    $op = [string]$req.op
    $res = $null

    if ($op -eq "health") {
      $isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
      $res = @{ ok = $true; elevated = $isAdmin; pid = $PID }
    }
    elseif ($op -eq "windows") {
      $inc = [bool]$req.includeOffscreen
      $res = @{ windows = [HivraWinCua]::ListWindows($inc) }
    }
    elseif ($op -eq "see") {
      $hwnd = [IntPtr]::new([int64]$req.windowId)
      $nodes = New-Object System.Collections.ArrayList
      try {
        $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwnd)
        $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
        function Walk-Uia($el, $depth) {
          if ($null -eq $el -or $depth -gt 18 -or $nodes.Count -ge 1500) { return }
          try {
            $cur = $el.Current
            $rect = $cur.BoundingRectangle
            if (-not $rect.IsEmpty -and -not [double]::IsInfinity($rect.X) -and -not [double]::IsNaN($rect.X) -and -not [double]::IsInfinity($rect.Y) -and -not [double]::IsNaN($rect.Y) -and -not [double]::IsInfinity($rect.Width) -and -not [double]::IsNaN($rect.Width) -and -not [double]::IsInfinity($rect.Height) -and -not [double]::IsNaN($rect.Height) -and [Math]::Abs($rect.X) -lt 1000000 -and [Math]::Abs($rect.Y) -lt 1000000 -and [Math]::Abs($rect.Width) -lt 1000000 -and [Math]::Abs($rect.Height) -lt 1000000) {
              $val = $null
              try {
                $vp = $null
                if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
                  $val = $vp.Current.Value
                }
              } catch {}
              $acts = @()
              try {
                $ip = $null
                if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { $acts += "Invoke" }
                if ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$ip)) { $acts += "Toggle" }
                if ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$ip)) { $acts += "Select" }
                if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$ip)) { $acts += "SetValue" }
              } catch {}
              $rid = ""
              try { $rid = ($el.GetRuntimeId() -join ".") } catch {}
              $elTitle = $cur.Name
              if ([string]::IsNullOrWhiteSpace($elTitle) -and -not [string]::IsNullOrWhiteSpace($cur.HelpText)) {
                $elTitle = $cur.HelpText
              }
              [void]$nodes.Add(@{
                role = $cur.ControlType.ProgrammaticName
                title = $elTitle
                value = $val
                enabled = $cur.IsEnabled
                focused = $cur.HasKeyboardFocus
                actions = $acts
                depth = $depth
                nativeId = $rid
                frame = @{ x = [int]$rect.X; y = [int]$rect.Y; width = [int]$rect.Width; height = [int]$rect.Height }
              })
            }
          } catch {}
          try {
            $child = $walker.GetFirstChild($el)
            while ($null -ne $child -and $nodes.Count -lt 1500) {
              Walk-Uia $child ($depth + 1)
              $child = $walker.GetNextSibling($child)
            }
          } catch {}
        }
        Walk-Uia $root 0
      } catch {}
      $cap = $null
      if ([bool]$req.wantScreenshot) {
        $cap = [HivraWinCua]::CaptureWindow($hwnd, [int]$req.width, [int]$req.height, [int]$req.maxWidth, [int]$req.maxHeight, [string]$req.screenshotPath, [bool]$req.wantBase64)
      }
      $res = @{
        nodes = $nodes
        screenshotPath = if ($null -ne $cap) { $cap["screenshotPath"] } else { $null }
        screenshotBase64 = if ($null -ne $cap) { $cap["screenshotBase64"] } else { $null }
        width = if ($null -ne $cap) { $cap["width"] } else { $null }
        height = if ($null -ne $cap) { $cap["height"] } else { $null }
      }
    }
    elseif ($op -eq "click") {
      $hwnd = [IntPtr]::new([int64]$req.windowId)
      $btn = [string]$req.button
      $cnt = [int]$req.count
      $delivery = [string]$req.delivery
      $rid = [string]$req.nativeId
      $modVks = [uint16[]]@($req.modVks | ForEach-Object { [uint16]$_ })
      $route = ""

      if ($delivery -ne "foreground" -and -not [bool]$req.forcePointer -and -not [string]::IsNullOrEmpty($rid) -and $btn -eq "left" -and $cnt -eq 1 -and $modVks.Length -eq 0) {
        try {
          $el = Find-UiaByRuntimeId $hwnd $rid
          if ($null -ne $el) {
            $p = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$p)) { $p.Invoke(); $route = "uia_invoke" }
            elseif ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)) { $p.Toggle(); $route = "uia_toggle" }
            elseif ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$p)) { $p.Select(); $route = "uia_select" }
          }
        } catch {}
      }

      if (-not $route) {
        if ($delivery -eq "foreground" -or [bool]$req.forcePointer) {
          if ([HivraWinCua]::IsIconic($hwnd)) { [void][HivraWinCua]::ShowWindow($hwnd, 9) }
          [void][HivraWinCua]::SetForegroundWindow($hwnd)
          Start-Sleep -Milliseconds 35
          $sent = [HivraWinCua]::SendMouseClick([int]$req.screenX, [int]$req.screenY, $btn, $cnt, $modVks)
          if ($sent -eq 0) {
            throw "Windows SendInput returned 0 (target window may be elevated/Admin under UIPI, a UAC dialog, or the lock screen)."
          }
          $route = "win32_sendinput_click"
        } else {
          $lparam = [HivraWinCua]::ScreenToClientLParam($hwnd, [int]$req.screenX, [int]$req.screenY, [int]$req.lx, [int]$req.ly)
          $downMsg = if ($btn -eq "right") { 0x0204 } elseif ($btn -eq "middle") { 0x0207 } else { 0x0201 }
          $upMsg = if ($btn -eq "right") { 0x0205 } elseif ($btn -eq "middle") { 0x0208 } else { 0x0202 }
          $wparam = [IntPtr]::new($(if ($btn -eq "right") { 2 } elseif ($btn -eq "middle") { 0x10 } else { 1 }))
          foreach ($mv in $modVks) { [void][HivraWinCua]::PostMessageW($hwnd, 0x0100, [IntPtr]::new($mv), [IntPtr]::Zero) }
          for ($i = 0; $i -lt $cnt; $i++) {
            [void][HivraWinCua]::PostMessageW($hwnd, $downMsg, $wparam, $lparam)
            Start-Sleep -Milliseconds 18
            [void][HivraWinCua]::PostMessageW($hwnd, $upMsg, [IntPtr]::Zero, $lparam)
            if ($i + 1 -lt $cnt) { Start-Sleep -Milliseconds 35 }
          }
          for ($i = $modVks.Length - 1; $i -ge 0; $i--) { [void][HivraWinCua]::PostMessageW($hwnd, 0x0101, [IntPtr]::new($modVks[$i]), [IntPtr]::Zero) }
          $route = "win32_postmessage_click"
        }
      }
      $res = @{ ok = $true; route = $route }
    }
    elseif ($op -eq "type") {
      $hwnd = [IntPtr]::new([int64]$req.windowId)
      $text = [string]$req.text
      $delivery = [string]$req.delivery
      $rid = [string]$req.nativeId
      $clearFirst = [bool]$req.clearFirst
      $route = ""

      if ($delivery -ne "foreground" -and -not [string]::IsNullOrEmpty($rid)) {
        try {
          $el = Find-UiaByRuntimeId $hwnd $rid
          if ($null -ne $el) {
            $vp = $null
            if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp) -and -not $vp.Current.IsReadOnly) {
              $nextVal = if ($clearFirst) { $text } else { ([string]$vp.Current.Value) + $text }
              $vp.SetValue($nextVal)
              $route = "uia_value_set"
            }
          }
        } catch {}
      }

      if (-not $route) {
        if ($delivery -eq "foreground") {
          if ([HivraWinCua]::IsIconic($hwnd)) { [void][HivraWinCua]::ShowWindow($hwnd, 9) }
          [void][HivraWinCua]::SetForegroundWindow($hwnd)
          Start-Sleep -Milliseconds 35
          if ([bool]$req.clickFirst) {
            if ([HivraWinCua]::SendMouseClick([int]$req.screenX, [int]$req.screenY, "left", 1, [uint16[]]@()) -eq 0) {
              throw "Windows SendInput returned 0 while focusing field (possible UIPI/UAC/lock screen)."
            }
            Start-Sleep -Milliseconds 25
          }
          if ($clearFirst) {
            [void][HivraWinCua]::SendKeyCombo(0x41, [uint16[]]@(0x11))
            Start-Sleep -Milliseconds 15
            [void][HivraWinCua]::SendKeyCombo(0x08, [uint16[]]@())
            Start-Sleep -Milliseconds 15
          }
          if ([HivraWinCua]::SendUnicodeText($text) -eq 0) {
            throw "Windows SendInput returned 0 while typing (possible UIPI/UAC/lock screen)."
          }
          $route = "win32_sendinput_unicode"
        } else {
          if ([bool]$req.clickFirst) {
            $lparam = [HivraWinCua]::ScreenToClientLParam($hwnd, [int]$req.screenX, [int]$req.screenY, [int]$req.lx, [int]$req.ly)
            [void][HivraWinCua]::PostMessageW($hwnd, 0x0201, [IntPtr]::new(1), $lparam)
            Start-Sleep -Milliseconds 15
            [void][HivraWinCua]::PostMessageW($hwnd, 0x0202, [IntPtr]::Zero, $lparam)
            Start-Sleep -Milliseconds 20
          }
          if ($clearFirst) {
            [void][HivraWinCua]::PostMessageW($hwnd, 0x0100, [IntPtr]::new(0x11), [IntPtr]::Zero)
            [void][HivraWinCua]::PostMessageW($hwnd, 0x0100, [IntPtr]::new(0x41), [IntPtr]::Zero)
            [void][HivraWinCua]::PostMessageW($hwnd, 0x0101, [IntPtr]::new(0x41), [IntPtr]::Zero)
            [void][HivraWinCua]::PostMessageW($hwnd, 0x0101, [IntPtr]::new(0x11), [IntPtr]::Zero)
            [void][HivraWinCua]::PostMessageW($hwnd, 0x0100, [IntPtr]::new(0x08), [IntPtr]::Zero)
            [void][HivraWinCua]::PostMessageW($hwnd, 0x0101, [IntPtr]::new(0x08), [IntPtr]::Zero)
            Start-Sleep -Milliseconds 15
          }
          foreach ($ch in $text.ToCharArray()) {
            $code = [int]$ch
            if ($code -eq 13) { continue }
            if ($code -eq 10) {
              [void][HivraWinCua]::PostMessageW($hwnd, 0x0100, [IntPtr]::new(0x0D), [IntPtr]::Zero)
              [void][HivraWinCua]::PostMessageW($hwnd, 0x0101, [IntPtr]::new(0x0D), [IntPtr]::Zero)
            } elseif ($code -eq 9) {
              [void][HivraWinCua]::PostMessageW($hwnd, 0x0100, [IntPtr]::new(0x09), [IntPtr]::Zero)
              [void][HivraWinCua]::PostMessageW($hwnd, 0x0101, [IntPtr]::new(0x09), [IntPtr]::Zero)
            } else {
              [void][HivraWinCua]::PostMessageW($hwnd, 0x0102, [IntPtr]::new($code), [IntPtr]::Zero)
            }
            Start-Sleep -Milliseconds 4
          }
          $route = "win32_postmessage_char"
        }
      }
      $res = @{ ok = $true; route = $route }
    }
    elseif ($op -eq "key") {
      $hwnd = [IntPtr]::new([int64]$req.windowId)
      $vk = [uint16]$req.vk
      $modVks = [uint16[]]@($req.modVks | ForEach-Object { [uint16]$_ })
      $delivery = [string]$req.delivery
      if ($delivery -eq "foreground") {
        if ([HivraWinCua]::IsIconic($hwnd)) { [void][HivraWinCua]::ShowWindow($hwnd, 9) }
        [void][HivraWinCua]::SetForegroundWindow($hwnd)
        Start-Sleep -Milliseconds 30
        if ([HivraWinCua]::SendKeyCombo($vk, $modVks) -eq 0) {
          throw "Windows SendInput returned 0 while sending key combo (possible UIPI/UAC/lock screen)."
        }
        $res = @{ ok = $true; route = "win32_sendinput_key" }
      } else {
        foreach ($mv in $modVks) { [void][HivraWinCua]::PostMessageW($hwnd, 0x0100, [IntPtr]::new($mv), [IntPtr]::Zero) }
        [void][HivraWinCua]::PostMessageW($hwnd, 0x0100, [IntPtr]::new($vk), [IntPtr]::Zero)
        Start-Sleep -Milliseconds 10
        [void][HivraWinCua]::PostMessageW($hwnd, 0x0101, [IntPtr]::new($vk), [IntPtr]::Zero)
        for ($i = $modVks.Length - 1; $i -ge 0; $i--) { [void][HivraWinCua]::PostMessageW($hwnd, 0x0101, [IntPtr]::new($modVks[$i]), [IntPtr]::Zero) }
        $res = @{ ok = $true; route = "win32_postmessage_key" }
      }
    }
    elseif ($op -eq "scroll") {
      $hwnd = [IntPtr]::new([int64]$req.windowId)
      $wy = [int]$req.wheelY
      $wx = [int]$req.wheelX
      $delivery = [string]$req.delivery
      if ($delivery -eq "foreground") {
        if ([HivraWinCua]::IsIconic($hwnd)) { [void][HivraWinCua]::ShowWindow($hwnd, 9) }
        [void][HivraWinCua]::SetForegroundWindow($hwnd)
        Start-Sleep -Milliseconds 25
        if ([HivraWinCua]::SendMouseWheel([int]$req.screenX, [int]$req.screenY, $wy, $wx) -eq 0) {
          throw "Windows SendInput returned 0 while scrolling (possible UIPI/UAC/lock screen)."
        }
        $res = @{ ok = $true; route = "win32_sendinput_wheel" }
      } else {
        $lparam = [IntPtr]::new((([int]$req.screenY -band 0xFFFF) -shl 16) -bor ([int]$req.screenX -band 0xFFFF))
        if ($wy -ne 0) {
          $wp = [IntPtr]::new(($wy -band 0xFFFF) -shl 16)
          [void][HivraWinCua]::PostMessageW($hwnd, 0x020A, $wp, $lparam)
        }
        if ($wx -ne 0) {
          $wp = [IntPtr]::new(($wx -band 0xFFFF) -shl 16)
          [void][HivraWinCua]::PostMessageW($hwnd, 0x020E, $wp, $lparam)
        }
        $res = @{ ok = $true; route = "win32_postmessage_wheel" }
      }
    }
    elseif ($op -eq "drag") {
      $hwnd = [IntPtr]::new([int64]$req.windowId)
      $delivery = [string]$req.delivery
      if ($delivery -eq "foreground") {
        if ([HivraWinCua]::IsIconic($hwnd)) { [void][HivraWinCua]::ShowWindow($hwnd, 9) }
        [void][HivraWinCua]::SetForegroundWindow($hwnd)
        Start-Sleep -Milliseconds 30
        if ([HivraWinCua]::SendMouseDrag([int]$req.fromX, [int]$req.fromY, [int]$req.toX, [int]$req.toY, 8) -eq 0) {
          throw "Windows SendInput returned 0 while dragging (possible UIPI/UAC/lock screen)."
        }
        $res = @{ ok = $true; route = "win32_sendinput_drag" }
      } else {
        $pt1 = New-Object HivraWinCua+POINT
        $pt1.X = [int]$req.fromX; $pt1.Y = [int]$req.fromY
        $lx1 = [int]$req.lx1; $ly1 = [int]$req.ly1
        if ([HivraWinCua]::ScreenToClient($hwnd, [ref]$pt1)) { $lx1 = $pt1.X; $ly1 = $pt1.Y }
        $pt2 = New-Object HivraWinCua+POINT
        $pt2.X = [int]$req.toX; $pt2.Y = [int]$req.toY
        $lx2 = [int]$req.lx2; $ly2 = [int]$req.ly2
        if ([HivraWinCua]::ScreenToClient($hwnd, [ref]$pt2)) { $lx2 = $pt2.X; $ly2 = $pt2.Y }
        $lp1 = [IntPtr]::new((($ly1 -band 0xFFFF) -shl 16) -bor ($lx1 -band 0xFFFF))
        [void][HivraWinCua]::PostMessageW($hwnd, 0x0201, [IntPtr]::new(1), $lp1)
        for ($i = 1; $i -le 8; $i++) {
          $cx = $lx1 + [int][Math]::Round(($lx2 - $lx1) * $i / 8.0)
          $cy = $ly1 + [int][Math]::Round(($ly2 - $ly1) * $i / 8.0)
          $lpc = [IntPtr]::new((($cy -band 0xFFFF) -shl 16) -bor ($cx -band 0xFFFF))
          [void][HivraWinCua]::PostMessageW($hwnd, 0x0200, [IntPtr]::new(1), $lpc)
          Start-Sleep -Milliseconds 10
        }
        $lp2 = [IntPtr]::new((($ly2 -band 0xFFFF) -shl 16) -bor ($lx2 -band 0xFFFF))
        [void][HivraWinCua]::PostMessageW($hwnd, 0x0202, [IntPtr]::Zero, $lp2)
        $res = @{ ok = $true; route = "win32_postmessage_drag" }
      }
    }
    else {
      throw "Unknown Windows CUA op: $op"
    }

    $envelope = @{ id = $reqId; ok = $true; result = $res } | ConvertTo-Json -Compress -Depth 8
    [Console]::Out.WriteLine($envelope)
    [Console]::Out.Flush()
  } catch {
    $msg = ($_.Exception.Message -replace "[\\r\\n]+", " ").Trim()
    if (-not $msg) { $msg = "Windows CUA worker error" }
    $errEnv = @{ id = $reqId; ok = $false; error = $msg } | ConvertTo-Json -Compress -Depth 4
    [Console]::Out.WriteLine($errEnv)
    [Console]::Out.Flush()
  }
}
`;
}

