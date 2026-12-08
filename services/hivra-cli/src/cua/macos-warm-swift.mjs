/**
 * Native Swift macOS CUA worker compiled once per content hash when `swiftc` is present.
 * Provides sub-50ms AXUIElement tree inspection, Stage Manager window resolution via
 * `_AXUIElementGetWindow`, zero-focus-steal AXPress/AXConfirm/AXValue/AXScrollBar/CGEventPostToPid
 * delivery, and honest TCC preflight checks (`AXIsProcessTrusted` + `CGPreflightScreenCaptureAccess`).
 */
export function buildMacOSWarmSwiftSource() {
  return String.raw`import Cocoa
import ApplicationServices
import CoreGraphics
import Foundation
import ImageIO

@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ element: AXUIElement, _ windowID: UnsafeMutablePointer<CGWindowID>) -> AXError

let NOISE_APPS: Set<String> = [
  "WindowManager", "CursorUIViewService", "AutoFill",
  "TextInputMenuAgent", "TextInputSwitcher", "Dock",
  "ControlCenter", "NotificationCenter", "Spotlight",
  "Wallpaper", "universalAccessAuthWarn",
]

let SENSITIVE_EXACT: Set<String> = [
  "passwords", "com.apple.passwords", "com.apple.passwords.menubar",
  "com.apple.safari.passwordbreachagent", "com.apple.loginwindow",
  "com.apple.securityagent", "com.apple.keychainaccess",
]

let SENSITIVE_SUBSTRINGS: [String] = [
  "1password", "bitwarden", "keepass", "dashlane", "lastpass",
  "proton pass", "proton-pass", "nordpass", "enpass", "roboform",
  "keeperpasswordmanager", "keeper password manager", "securityagent", "coreautha",
  "authenticationservices", "authorizationhost", "localauthentication",
  "keychain access", "credentialuibroker", "loginwindow", "screensaver",
  "universalaccessauthwarn",
]

let GENERIC_ROLE_DESCRIPTIONS: Set<String> = [
  "button", "text", "image", "group", "scroll bar", "toolbar", "tab group",
  "split group", "scroll area", "standard window", "window", "menu item",
]

struct CachedAxElement {
  let el: AXUIElement
  let role: String
  let label: String?
  let frame: CGRect
}

struct WalkedFrameItem {
  let nativeId: String
  let role: String
  let clickable: Bool
  let frame: CGRect
  let el: AXUIElement
}

var windowElementCache: [Int: [String: CachedAxElement]] = [:]
var windowWalkedFrames: [Int: [WalkedFrameItem]] = [:]
var windowCacheOrder: [Int] = []

func normalizeAppToken(_ raw: String) -> String {
  let folded = raw.precomposedStringWithCompatibilityMapping.lowercased()
  var scalars = String.UnicodeScalarView()
  for s in folded.unicodeScalars {
    let v = s.value
    if (v >= 0x200B && v <= 0x200F) || (v >= 0x202A && v <= 0x202E) || (v >= 0x2060 && v <= 0x206F) || v == 0xFEFF || v == 0x00AD {
      continue
    }
    scalars.append(s)
  }
  return String(scalars).trimmingCharacters(in: .whitespacesAndNewlines)
}

func isSensitiveApp(appName: String, bundleId: String, extraTokens: [String] = []) -> Bool {
  let app = normalizeAppToken(appName)
  let bundle = normalizeAppToken(bundleId)
  if (!app.isEmpty && SENSITIVE_EXACT.contains(app)) || (!bundle.isEmpty && SENSITIVE_EXACT.contains(bundle)) {
    return true
  }
  for needle in SENSITIVE_SUBSTRINGS {
    if (!app.isEmpty && app.contains(needle)) || (!bundle.isEmpty && bundle.contains(needle)) {
      return true
    }
  }
  for rawTok in extraTokens {
    let tok = normalizeAppToken(rawTok)
    if !tok.isEmpty && ((!app.isEmpty && app.contains(tok)) || (!bundle.isEmpty && bundle.contains(tok))) {
      return true
    }
  }
  return false
}

func axAttr(_ el: AXUIElement, _ key: String) -> AnyObject? {
  var val: AnyObject?
  let err = AXUIElementCopyAttributeValue(el, key as CFString, &val)
  return err == .success ? val : nil
}

func axRawString(_ el: AXUIElement, _ key: String) -> String? {
  guard let raw = axAttr(el, key) else { return nil }
  if let s = raw as? String { return s }
  if let attrStr = raw as? NSAttributedString { return attrStr.string }
  if let num = raw as? NSNumber { return num.stringValue }
  return nil
}

func axString(_ el: AXUIElement, _ key: String) -> String? {
  guard let raw = axRawString(el, key) else { return nil }
  let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
  return trimmed.isEmpty ? nil : trimmed
}

func axBool(_ el: AXUIElement, _ key: String) -> Bool? {
  guard let raw = axAttr(el, key) else { return nil }
  if CFGetTypeID(raw) == CFBooleanGetTypeID() {
    return CFBooleanGetValue((raw as! CFBoolean))
  }
  if let num = raw as? NSNumber {
    return num.boolValue
  }
  return nil
}

func axPoint(_ el: AXUIElement) -> CGPoint? {
  guard let raw = axAttr(el, kAXPositionAttribute), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
  var pt = CGPoint.zero
  return AXValueGetValue((raw as! AXValue), .cgPoint, &pt) ? pt : nil
}

func axSize(_ el: AXUIElement) -> CGSize? {
  guard let raw = axAttr(el, kAXSizeAttribute), CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
  var sz = CGSize.zero
  return AXValueGetValue((raw as! AXValue), .cgSize, &sz) ? sz : nil
}

func safeCoordInt(_ v: CGFloat) -> Int? {
  guard v.isFinite, abs(v) < 1_000_000 else { return nil }
  return Int(v.rounded())
}

func axFrame(_ el: AXUIElement) -> CGRect? {
  guard let pt = axPoint(el), let sz = axSize(el) else { return nil }
  guard pt.x.isFinite, pt.y.isFinite, sz.width.isFinite, sz.height.isFinite,
        abs(pt.x) < 1_000_000, abs(pt.y) < 1_000_000, abs(sz.width) < 1_000_000, abs(sz.height) < 1_000_000 else {
    return nil
  }
  return CGRect(origin: pt, size: sz)
}

func axActions(_ el: AXUIElement) -> [String] {
  var arr: CFArray?
  guard AXUIElementCopyActionNames(el, &arr) == .success, let list = arr as? [String] else { return [] }
  return list.map { raw in
    if raw.hasPrefix("Name:"), let nl = raw.firstIndex(of: "\n") {
      return String(raw[raw.index(raw.startIndex, offsetBy: 5)..<nl]).trimmingCharacters(in: .whitespaces)
    }
    return raw
  }.filter { !$0.isEmpty }
}

func axWindowId(_ el: AXUIElement) -> Int {
  var wid: CGWindowID = 0
  if _AXUIElementGetWindow(el, &wid) == .success && wid > 0 {
    return Int(wid)
  }
  return 0
}

func isUsefulIdentifier(_ id: String) -> Bool {
  if id.isEmpty || id.count > 64 { return false }
  if id.range(of: #"^[0-9a-fA-F-]{20,}$"#, options: .regularExpression) != nil { return false }
  return true
}

func isGenericRoleDesc(_ s: String, _ roleDesc: String?) -> Bool {
  let lc = s.lowercased()
  if GENERIC_ROLE_DESCRIPTIONS.contains(lc) { return true }
  if let rd = roleDesc?.lowercased(), !rd.isEmpty, lc == rd { return true }
  return false
}

func isClickableRole(_ role: String, _ actions: [String]) -> Bool {
  let clean = role.replacingOccurrences(of: "AX", with: "").lowercased()
  let interactive: Set<String> = [
    "button", "link", "textfield", "searchfield", "textarea", "checkbox",
    "radiobutton", "popupbutton", "menuitem", "menubaritem", "combobox",
    "slider", "tab", "switch", "disclosuretriangle", "row", "cell",
    "incrementor", "stepper",
  ]
  if interactive.contains(clean) { return true }
  let pressable: Set<String> = ["axpress", "axconfirm", "axopen", "axpick", "axincrement", "axdecrement"]
  return actions.contains { pressable.contains($0.lowercased()) }
}

func resolveTargetAxWindow(pid: Int, windowId: Int, title: String) -> AXUIElement? {
  let axApp = AXUIElementCreateApplication(pid_t(pid))
  AXUIElementSetMessagingTimeout(axApp, 1.5)
  let wins = (axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
  if windowId > 0 {
    return wins.first(where: { axWindowId($0) == windowId })
  }
  if !title.isEmpty {
    return wins.first(where: { axString($0, kAXTitleAttribute) == title })
  }
  return wins.first
}

func listWindowsOp(includeOffscreen: Bool, extraBlockedTokens: [String]) -> [[String: Any]] {
  let fgPid = Int(NSWorkspace.shared.frontmostApplication?.processIdentifier ?? -1)
  var axByWid: [Int: (pid: Int, appName: String, bundleId: String, title: String, bounds: CGRect, minimized: Bool)] = [:]

  for app in NSWorkspace.shared.runningApplications {
    if app.activationPolicy != .regular { continue }
    let appName = app.localizedName ?? "Unknown"
    if NOISE_APPS.contains(appName) { continue }
    let pid = Int(app.processIdentifier)
    let bundleId = app.bundleIdentifier ?? ""
    if isSensitiveApp(appName: appName, bundleId: bundleId, extraTokens: extraBlockedTokens) { continue }
    let axApp = AXUIElementCreateApplication(pid_t(pid))
  AXUIElementSetMessagingTimeout(axApp, 1.5)
    AXUIElementSetMessagingTimeout(axApp, 0.25)
    guard let wins = axAttr(axApp, kAXWindowsAttribute) as? [AXUIElement], !wins.isEmpty else { continue }
    for w in wins {
      let wid = axWindowId(w)
      guard wid > 0, let frame = axFrame(w), frame.width >= 40, frame.height >= 40 else { continue }
      let title = axString(w, kAXTitleAttribute) ?? ""
      let minimized = axBool(w, kAXMinimizedAttribute) ?? false
      axByWid[wid] = (pid: pid, appName: appName, bundleId: bundleId, title: title, bounds: frame, minimized: minimized)
    }
  }

  let onScreenCgList = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
  var onScreenCgWids: Set<Int> = []
  for raw in onScreenCgList {
    if ((raw[kCGWindowLayer as String] as? Int) ?? 0) == 0,
       let wid = raw[kCGWindowNumber as String] as? Int, wid > 0 {
      onScreenCgWids.insert(wid)
    }
  }
  let cgList: [[String: Any]] = includeOffscreen
    ? ((CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? [])
    : onScreenCgList
  var bundleByPid: [Int: String] = [:]
  var seenWids: Set<Int> = []
  var out: [[String: Any]] = []
  var z = 0

  for raw in cgList {
    let layer = (raw[kCGWindowLayer as String] as? Int) ?? 0
    if layer != 0 { continue }
    let appName = (raw[kCGWindowOwnerName as String] as? String) ?? "Unknown"
    if NOISE_APPS.contains(appName) { continue }
    var title = (raw[kCGWindowName as String] as? String) ?? ""
    if appName == "Open and Save Panel Service" && title.isEmpty { continue }
    let wid = (raw[kCGWindowNumber as String] as? Int) ?? 0
    let pid = (raw[kCGWindowOwnerPID as String] as? Int) ?? 0
    let isOnScreen = wid > 0 ? onScreenCgWids.contains(wid) : ((raw[kCGWindowIsOnscreen as String] as? Bool) ?? false)
    let mem = (raw[kCGWindowMemoryUsage as String] as? Int) ?? 0
    let bDict = (raw[kCGWindowBounds as String] as? [String: Any]) ?? [:]
    var bx = (bDict["X"] as? Double) ?? 0
    var by = (bDict["Y"] as? Double) ?? 0
    var bw = (bDict["Width"] as? Double) ?? 0
    var bh = (bDict["Height"] as? Double) ?? 0

    let axInfo = axByWid[wid]
    var bundleId = axInfo?.bundleId ?? bundleByPid[pid] ?? ""
    if bundleId.isEmpty {
      bundleId = NSRunningApplication(processIdentifier: pid_t(pid))?.bundleIdentifier ?? ""
      bundleByPid[pid] = bundleId
    }
    let isSensitive = isSensitiveApp(appName: appName, bundleId: bundleId, extraTokens: extraBlockedTokens)
    if !isSensitive && !isOnScreen && axInfo == nil && title.isEmpty && Int(bw) == 500 && Int(bh) == 500 && Int(bx) == 0 && Int(by) == 482 && mem <= 4096 {
      continue
    }
    if let ax = axInfo {
      if title.isEmpty && !ax.title.isEmpty { title = ax.title }
      // Stage Manager strip proxies report small bounds in CGWindowList while AXWindow keeps real geometry.
      let axArea = Double(ax.bounds.size.width * ax.bounds.size.height)
      let cgArea = bw * bh
      let looksLikeStripProxy = bw < 40 || bh < 40 || (axArea > 0 && cgArea < axArea * 0.45)
      if looksLikeStripProxy {
        bx = Double(ax.bounds.origin.x)
        by = Double(ax.bounds.origin.y)
        bw = Double(ax.bounds.size.width)
        bh = Double(ax.bounds.size.height)
      }
    }
    let minDim: Double = isSensitive ? 24 : 40
    if bw < minDim || bh < minDim { continue }
    if isSensitive {
      title = ""
    }
    if wid > 0 { seenWids.insert(wid) }
    out.append([
      "windowId": wid,
      "pid": pid,
      "bundleId": bundleId,
      "appName": appName,
      "title": title,
      "bounds": ["x": safeCoordInt(CGFloat(bx)) ?? 0, "y": safeCoordInt(CGFloat(by)) ?? 0, "width": safeCoordInt(CGFloat(bw)) ?? 0, "height": safeCoordInt(CGFloat(bh)) ?? 0],
      "isOnScreen": isOnScreen,
      "layer": 0,
      "zIndex": z,
      "isActiveApp": pid == fgPid,
    ])
    z += 1
  }

  if includeOffscreen {
    for (wid, ax) in axByWid {
      if seenWids.contains(wid) { continue }
      out.append([
        "windowId": wid,
        "pid": ax.pid,
        "bundleId": ax.bundleId,
        "appName": ax.appName,
        "title": ax.title,
        "bounds": [
          "x": safeCoordInt(ax.bounds.origin.x) ?? 0,
          "y": safeCoordInt(ax.bounds.origin.y) ?? 0,
          "width": safeCoordInt(ax.bounds.size.width) ?? 0,
          "height": safeCoordInt(ax.bounds.size.height) ?? 0,
        ],
        "isOnScreen": onScreenCgWids.contains(wid),
        "layer": 0,
        "zIndex": z,
        "isActiveApp": ax.pid == fgPid,
      ])
      z += 1
    }
  }
  return out
}

func runCaptureCommand(_ launchPath: String, _ args: [String]) -> (code: Int32, stderr: String) {
  let proc = Process()
  proc.executableURL = URL(fileURLWithPath: launchPath)
  proc.arguments = args
  proc.standardOutput = FileHandle.nullDevice
  let errPipe = Pipe()
  proc.standardError = errPipe
  do {
    try proc.run()
    let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
    proc.waitUntilExit()
    let errText = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return (proc.terminationStatus, errText)
  } catch {
    return (-1, error.localizedDescription)
  }
}

func imagePixelSize(_ filePath: String) -> (width: Int, height: Int)? {
  let url = URL(fileURLWithPath: filePath) as CFURL
  guard let src = CGImageSourceCreateWithURL(url, nil),
        let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
        let w = props[kCGImagePropertyPixelWidth] as? Int,
        let h = props[kCGImagePropertyPixelHeight] as? Int,
        w > 0, h > 0 else {
    return nil
  }
  return (w, h)
}

func walkAxTree(pid: Int, windowId: Int, title: String) -> [[String: Any]] {
  guard let win = resolveTargetAxWindow(pid: pid, windowId: windowId, title: title) else { return [] }
  let axApp = AXUIElementCreateApplication(pid_t(pid))
  AXUIElementSetMessagingTimeout(axApp, 1.5)
  let initialKids = (axAttr(win, kAXChildrenAttribute) as? [AXUIElement]) ?? []
  if initialKids.count <= 2 {
    _ = AXUIElementSetAttributeValue(axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
  }

  var nodes: [[String: Any]] = []
  var elMap: [String: CachedAxElement] = [:]
  var hitList: [WalkedFrameItem] = []
  var queue: [(el: AXUIElement, depth: Int, path: String)] = [(win, 0, "0")]
  var qIdx = 0

  while qIdx < queue.count && nodes.count < 1200 {
    let item = queue[qIdx]
    qIdx += 1
    let el = item.el
    let role = axString(el, kAXRoleAttribute) ?? ""
    if let frame = axFrame(el), frame.width >= 2, frame.height >= 2 {
      let subrole = axString(el, kAXSubroleAttribute)
      let rawTitle = axString(el, kAXTitleAttribute)
      let roleDesc = axString(el, kAXRoleDescriptionAttribute)
      let rawDesc = axString(el, kAXDescriptionAttribute)
      let identifier = axString(el, kAXIdentifierAttribute)
      let help = axString(el, kAXHelpAttribute)
      let placeholder = axString(el, kAXPlaceholderValueAttribute)
      let val = axString(el, kAXValueAttribute)
      let enabled = axBool(el, kAXEnabledAttribute) ?? true
      let focused = axBool(el, kAXFocusedAttribute) ?? false
      let acts = axActions(el)

      var label: String? = nil
      if let d = rawDesc, !isGenericRoleDesc(d, roleDesc) {
        label = d
      }
      if rawTitle == nil && label == nil {
        if role == "AXButton" || role == "AXCheckBox" || role == "AXRadioButton" || role == "AXMenuItem" || role == "AXTab" {
          if let kids = axAttr(el, kAXChildrenAttribute) as? [AXUIElement] {
            for k in kids {
              if (axString(k, kAXRoleAttribute) ?? "") == "AXStaticText" {
                if let childText = axString(k, kAXValueAttribute) ?? axString(k, kAXTitleAttribute) {
                  label = childText
                  break
                }
              }
            }
          }
        }
        if label == nil, let ident = identifier, isUsefulIdentifier(ident) {
          label = ident
        } else if label == nil, let h = help {
          label = h
        } else if label == nil, let sr = subrole {
          if sr == "AXCloseButton" { label = "close button" }
          else if sr == "AXMinimizeButton" { label = "minimise button" }
          else if sr == "AXZoomButton" { label = "zoom button" }
          else if sr == "AXFullScreenButton" { label = "full screen button" }
        }
      }

      var nodeDict: [String: Any] = [
        "role": role,
        "enabled": enabled,
        "focused": focused,
        "actions": acts,
        "depth": item.depth,
        "nativeId": item.path,
        "frame": [
          "x": Int(frame.origin.x.rounded()),
          "y": Int(frame.origin.y.rounded()),
          "width": Int(frame.size.width.rounded()),
          "height": Int(frame.size.height.rounded()),
        ],
      ]
      if let sr = subrole { nodeDict["subrole"] = sr }
      if let t = rawTitle { nodeDict["title"] = t }
      if let l = label { nodeDict["label"] = l }
      if let v = val { nodeDict["value"] = v }
      if let ph = placeholder { nodeDict["placeholder"] = ph }
      nodes.append(nodeDict)

      elMap[item.path] = CachedAxElement(el: el, role: role, label: label ?? rawTitle, frame: frame)
      hitList.append(WalkedFrameItem(nativeId: item.path, role: role, clickable: isClickableRole(role, acts), frame: frame, el: el))
    }

    if item.depth < 14, let kids = axAttr(el, kAXChildrenAttribute) as? [AXUIElement] {
      for (idx, child) in kids.enumerated() {
        if nodes.count + (queue.count - qIdx) >= 1600 { break }
        queue.append((child, item.depth + 1, "\(item.path).\(idx)"))
      }
    }
  }

  let cacheKey = windowId > 0 ? windowId : pid
  windowElementCache[cacheKey] = elMap
  windowWalkedFrames[cacheKey] = hitList
  windowCacheOrder.removeAll { $0 == cacheKey }
  windowCacheOrder.append(cacheKey)
  while windowCacheOrder.count > 32 {
    let oldest = windowCacheOrder.removeFirst()
    windowElementCache.removeValue(forKey: oldest)
    windowWalkedFrames.removeValue(forKey: oldest)
  }
  return nodes
}

enum ResolveElementResult {
  case found(AXUIElement, CachedAxElement?)
  case stale(String)
}

func resolveElement(pid: Int, windowId: Int, title: String, nativeId: String) -> ResolveElementResult {
  let cacheKey = windowId > 0 ? windowId : pid
  guard !nativeId.isEmpty else {
    guard let win = resolveTargetAxWindow(pid: pid, windowId: windowId, title: title) else {
      return .stale("Target window not found for AX resolution.")
    }
    return .found(win, nil)
  }
  guard let winMap = windowElementCache[cacheKey], let cached = winMap[nativeId] else {
    return .stale("Element \(nativeId) not found in AX cache for window \(cacheKey). Run see() first.")
  }
  guard let liveRole = axString(cached.el, kAXRoleAttribute), liveRole == cached.role else {
    return .stale("Element \(nativeId) is stale (role changed or element removed). Run see() first.")
  }
  return .found(cached.el, cached)
}

func hitTestElement(pid: Int, windowId: Int, title: String, x: Double, y: Double) -> AXUIElement? {
  let cacheKey = windowId > 0 ? windowId : pid
  if windowWalkedFrames[cacheKey] == nil {
    _ = walkAxTree(pid: pid, windowId: windowId, title: title)
  }
  guard let items = windowWalkedFrames[cacheKey] else { return nil }
  let pt = CGPoint(x: x, y: y)
  var candidates: [(area: CGFloat, clickable: Bool, el: AXUIElement, frame: CGRect)] = []
  for item in items {
    if item.role == "AXWindow" || !item.frame.contains(pt) { continue }
    let area = item.frame.width * item.frame.height
    candidates.append((area, item.clickable, item.el, item.frame))
  }
  candidates.sort { a, b in
    if a.clickable != b.clickable { return a.clickable && !b.clickable }
    return a.area < b.area
  }
  for cand in candidates {
    guard axString(cand.el, kAXRoleAttribute) != nil else { continue }
    if axBool(cand.el, kAXEnabledAttribute) == false { continue }
    let liveFrame = axFrame(cand.el) ?? cand.frame
    if !liveFrame.contains(pt) { continue }
    return cand.el
  }
  return nil
}

func activatePid(_ pid: Int) {
  if let app = NSRunningApplication(processIdentifier: pid_t(pid)) {
    if #available(macOS 14.0, *) {
      app.activate()
    } else {
      app.activate(options: [.activateIgnoringOtherApps])
    }
    usleep(50_000)
  }
}

func postMouseEvent(pid: Int, windowId: Int, type: CGEventType, pt: CGPoint, button: CGMouseButton, clickState: Int64, flags: UInt64, foreground: Bool) {
  guard let ev = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: pt, mouseButton: button) else { return }
  if flags != 0 { ev.flags = CGEventFlags(rawValue: flags) }
  if clickState > 0 { ev.setIntegerValueField(.mouseEventClickState, value: clickState) }
  if foreground {
    ev.post(tap: .cghidEventTap)
  } else {
    if windowId > 0 {
      ev.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(windowId))
      ev.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(windowId))
    }
    ev.postToPid(pid_t(pid))
  }
}

func postKeyEvent(pid: Int, keyCode: CGKeyCode, down: Bool, flags: UInt64, foreground: Bool) {
  guard let ev = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: down) else { return }
  if flags != 0 { ev.flags = CGEventFlags(rawValue: flags) }
  if foreground { ev.post(tap: .cghidEventTap) } else { ev.postToPid(pid_t(pid)) }
}

func postUnicodeString(pid: Int, text: String, foreground: Bool) {
  for ch in text {
    if ch == "\r" { continue }
    if ch == "\n" {
      postKeyEvent(pid: pid, keyCode: 36, down: true, flags: 0, foreground: foreground)
      postKeyEvent(pid: pid, keyCode: 36, down: false, flags: 0, foreground: foreground)
      usleep(4_000)
      continue
    }
    if ch == "\t" {
      postKeyEvent(pid: pid, keyCode: 48, down: true, flags: 0, foreground: foreground)
      postKeyEvent(pid: pid, keyCode: 48, down: false, flags: 0, foreground: foreground)
      usleep(4_000)
      continue
    }
    let units = Array(String(ch).utf16)
    guard let dn = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true),
          let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false) else { continue }
    dn.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
    up.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
    if foreground {
      dn.post(tap: .cghidEventTap)
      up.post(tap: .cghidEventTap)
    } else {
      dn.postToPid(pid_t(pid))
      up.postToPid(pid_t(pid))
    }
    usleep(4_000)
  }
}

func seeOp(_ req: [String: Any]) -> [String: Any] {
  let pid = (req["pid"] as? Int) ?? 0
  let windowId = (req["windowId"] as? Int) ?? 0
  let title = (req["title"] as? String) ?? ""
  let nodes = walkAxTree(pid: pid, windowId: windowId, title: title)
  var warnings: [String] = []
  var screenshotPath: String? = nil
  var screenshotBase64: String? = nil
  var screenshotWidth: Int? = nil
  var screenshotHeight: Int? = nil

  let wantShot = (req["wantScreenshot"] as? Bool) ?? false
  let wantBase64 = (req["wantBase64"] as? Bool) ?? false
  let savePath = (req["screenshotPath"] as? String) ?? ""
  let isOnScreen = (req["isOnScreen"] as? Bool) ?? true
  let bx = (req["bx"] as? Int) ?? 0
  let by = (req["by"] as? Int) ?? 0
  let bw = (req["bw"] as? Int) ?? 0
  let bh = (req["bh"] as? Int) ?? 0
  let maxW = (req["maxWidth"] as? Int) ?? 0
  let maxH = (req["maxHeight"] as? Int) ?? 0

  if wantShot {
    if !CGPreflightScreenCaptureAccess() {
      warnings.append("Window screenshot failed (check Screen Recording permission): host process lacks Screen Recording permission.")
    } else {
      let usePng = savePath.lowercased().hasSuffix(".png")
      let ext = usePng ? "png" : "jpg"
      let tmpOut = !savePath.isEmpty
        ? savePath
        : URL(fileURLWithPath: NSTemporaryDirectory()).appendingPathComponent("hivra-cua-\(windowId)-\(UUID().uuidString.prefix(8)).\(ext)").path
      let parentUrl = URL(fileURLWithPath: tmpOut).deletingLastPathComponent()
      try? FileManager.default.createDirectory(at: parentUrl, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      defer {
        if savePath.isEmpty { try? FileManager.default.removeItem(atPath: tmpOut) }
      }

      var cap = runCaptureCommand("/usr/sbin/screencapture", ["-x", "-o", "-l", String(windowId), "-t", ext, tmpOut])
      if cap.code != 0 && isOnScreen && bw > 0 && bh > 0 {
        cap = runCaptureCommand("/usr/sbin/screencapture", ["-x", "-R", "\(bx),\(by),\(bw),\(bh)", "-t", ext, tmpOut])
      }
      if cap.code == 0, FileManager.default.fileExists(atPath: tmpOut) {
        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmpOut)
        if (maxW > 0 || maxH > 0), let cur = imagePixelSize(tmpOut) {
          let sx = maxW > 0 ? Double(maxW) / Double(cur.width) : 1.0
          let sy = maxH > 0 ? Double(maxH) / Double(cur.height) : 1.0
          let scale = min(sx, sy, 1.0)
          if scale < 1.0 {
            let targetW = max(1, Int((Double(cur.width) * scale).rounded()))
            let targetH = max(1, Int((Double(cur.height) * scale).rounded()))
            _ = runCaptureCommand("/usr/bin/sips", ["-z", String(targetH), String(targetW), tmpOut])
          }
        }
        if let finalSize = imagePixelSize(tmpOut) {
          screenshotWidth = finalSize.width
          screenshotHeight = finalSize.height
        } else {
          screenshotWidth = bw > 0 ? bw : nil
          screenshotHeight = bh > 0 ? bh : nil
        }
        if wantBase64, let data = try? Data(contentsOf: URL(fileURLWithPath: tmpOut)) {
          screenshotBase64 = data.base64EncodedString()
        }
        if !savePath.isEmpty { screenshotPath = savePath }
      } else {
        warnings.append("Window screenshot failed (check Screen Recording permission): \(cap.stderr)")
      }
    }
  }

  var out: [String: Any] = [
    "nodes": nodes,
    "warnings": warnings,
  ]
  if let sp = screenshotPath { out["screenshotPath"] = sp }
  if let sb = screenshotBase64 { out["screenshotBase64"] = sb }
  if let sw = screenshotWidth { out["screenshotWidth"] = sw }
  if let sh = screenshotHeight { out["screenshotHeight"] = sh }
  return out
}

func clickOp(_ req: [String: Any]) -> [String: Any] {
  let pid = (req["pid"] as? Int) ?? 0
  let windowId = (req["windowId"] as? Int) ?? 0
  let title = (req["title"] as? String) ?? ""
  let x = (req["x"] as? Double) ?? 0
  let y = (req["y"] as? Double) ?? 0
  let button = (req["button"] as? String) ?? "left"
  let count = max(1, (req["count"] as? Int) ?? 1)
  let rawFlags = (req["flags"] as? Int) ?? 0
  let flags = UInt64(clamping: max(0, rawFlags))
  let delivery = (req["delivery"] as? String) ?? "background"
  let forcePointer = (req["forcePointer"] as? Bool) ?? false
  let nativeId = (req["nativeId"] as? String) ?? ""
  let foreground = (delivery == "foreground" || forcePointer)

  if !foreground {
    var targetEl: AXUIElement? = nil
    if !nativeId.isEmpty {
      switch resolveElement(pid: pid, windowId: windowId, title: title, nativeId: nativeId) {
      case .stale(let msg):
        return ["ok": false, "error": msg]
      case .found(let el, _):
        targetEl = el
      }
    } else {
      targetEl = hitTestElement(pid: pid, windowId: windowId, title: title, x: x, y: y)
    }

    if let el = targetEl {
      let acts = axActions(el)
      if button == "left" && count == 1 && flags == 0 {
        if acts.contains("AXPress") && AXUIElementPerformAction(el, "AXPress" as CFString) == .success {
          return ["ok": true, "route": "macos_ax_press"]
        }
        if acts.contains("AXConfirm") && AXUIElementPerformAction(el, "AXConfirm" as CFString) == .success {
          return ["ok": true, "route": "macos_ax_confirm"]
        }
        if acts.contains("AXPick") && AXUIElementPerformAction(el, "AXPick" as CFString) == .success {
          return ["ok": true, "route": "macos_ax_pick"]
        }
        let role = axString(el, kAXRoleAttribute) ?? ""
        if ["AXTextField", "AXTextArea", "AXSearchField", "AXComboBox", "AXSecureTextField"].contains(role) {
          if AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success {
            let pt = CGPoint(x: x, y: y)
            postMouseEvent(pid: pid, windowId: windowId, type: .leftMouseDown, pt: pt, button: .left, clickState: 1, flags: 0, foreground: false)
            usleep(12_000)
            postMouseEvent(pid: pid, windowId: windowId, type: .leftMouseUp, pt: pt, button: .left, clickState: 1, flags: 0, foreground: false)
            return ["ok": true, "route": "macos_ax_focus"]
          }
        }
      } else if button == "right" && acts.contains("AXShowMenu") {
        if AXUIElementPerformAction(el, "AXShowMenu" as CFString) == .success {
          return ["ok": true, "route": "macos_ax_show_menu"]
        }
      }
    }
  }

  if foreground { activatePid(pid) }
  let pt = CGPoint(x: x, y: y)
  let btn: CGMouseButton = button == "right" ? .right : (button == "middle" ? .center : .left)
  let dnType: CGEventType = button == "right" ? .rightMouseDown : (button == "middle" ? .otherMouseDown : .leftMouseDown)
  let upType: CGEventType = button == "right" ? .rightMouseUp : (button == "middle" ? .otherMouseUp : .leftMouseUp)

  if foreground {
    postMouseEvent(pid: pid, windowId: windowId, type: .mouseMoved, pt: pt, button: btn, clickState: 0, flags: 0, foreground: true)
  }
  for c in 1...count {
    postMouseEvent(pid: pid, windowId: windowId, type: dnType, pt: pt, button: btn, clickState: Int64(c), flags: flags, foreground: foreground)
    usleep(15_000)
    postMouseEvent(pid: pid, windowId: windowId, type: upType, pt: pt, button: btn, clickState: Int64(c), flags: flags, foreground: foreground)
    if c < count { usleep(30_000) }
  }
  return ["ok": true, "route": foreground ? "macos_cgevent_click" : "macos_cgevent_pid_click"]
}

func typeOp(_ req: [String: Any]) -> [String: Any] {
  let pid = (req["pid"] as? Int) ?? 0
  let windowId = (req["windowId"] as? Int) ?? 0
  let title = (req["title"] as? String) ?? ""
  let text = (req["text"] as? String) ?? ""
  let clearFirst = (req["clearFirst"] as? Bool) ?? false
  let delivery = (req["delivery"] as? String) ?? "background"
  let nativeId = (req["nativeId"] as? String) ?? ""
  let clickFirst = (req["clickFirst"] as? Bool) ?? false
  let x = (req["x"] as? Double) ?? 0
  let y = (req["y"] as? Double) ?? 0
  let foreground = (delivery == "foreground")

  var resolvedTargetEl: AXUIElement? = nil
  if !foreground && !nativeId.isEmpty {
    switch resolveElement(pid: pid, windowId: windowId, title: title, nativeId: nativeId) {
    case .stale(let msg):
      return ["ok": false, "error": msg]
    case .found(let el, _):
      resolvedTargetEl = el
      let role = axString(el, kAXRoleAttribute) ?? ""
      let isSecure = role == "AXSecureTextField"
      var settable: DarwinBoolean = false
      if AXUIElementIsAttributeSettable(el, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue {
        if !isSecure || clearFirst {
          let cur = isSecure ? "" : (axRawString(el, kAXValueAttribute) ?? "")
          let nextVal = clearFirst ? text : (cur + text)
          if AXUIElementSetAttributeValue(el, kAXValueAttribute as CFString, nextVal as CFString) == .success {
            if isSecure {
              let charCount = (axAttr(el, kAXNumberOfCharactersAttribute) as? Int) ?? -1
              if charCount == nextVal.count {
                return ["ok": true, "route": "macos_ax_value"]
              }
            } else {
              let after = axRawString(el, kAXValueAttribute) ?? ""
              if after == nextVal || (!text.isEmpty && after.count >= nextVal.count && after.hasSuffix(text)) {
                return ["ok": true, "route": "macos_ax_value"]
              }
            }
          }
        }
      }
      _ = AXUIElementSetAttributeValue(el, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    }
  }

  if foreground {
    activatePid(pid)
    if clickFirst {
      let pt = CGPoint(x: x, y: y)
      postMouseEvent(pid: pid, windowId: windowId, type: .mouseMoved, pt: pt, button: .left, clickState: 0, flags: 0, foreground: true)
      postMouseEvent(pid: pid, windowId: windowId, type: .leftMouseDown, pt: pt, button: .left, clickState: 1, flags: 0, foreground: true)
      usleep(15_000)
      postMouseEvent(pid: pid, windowId: windowId, type: .leftMouseUp, pt: pt, button: .left, clickState: 1, flags: 0, foreground: true)
      usleep(30_000)
    }
  } else if clickFirst {
    let pt = CGPoint(x: x, y: y)
    postMouseEvent(pid: pid, windowId: windowId, type: .leftMouseDown, pt: pt, button: .left, clickState: 1, flags: 0, foreground: false)
    usleep(12_000)
    postMouseEvent(pid: pid, windowId: windowId, type: .leftMouseUp, pt: pt, button: .left, clickState: 1, flags: 0, foreground: false)
    usleep(20_000)
  }

  if clearFirst {
    if !foreground, let el = resolvedTargetEl {
      let numChars = (axAttr(el, kAXNumberOfCharactersAttribute) as? Int) ?? axRawString(el, kAXValueAttribute)?.utf16.count
      if numChars == 0 {
        // Already empty; nothing to clear.
      } else if let len = numChars, len > 0 {
        var range = CFRange(location: 0, length: len)
        if let rangeVal = AXValueCreate(.cfRange, &range),
           AXUIElementSetAttributeValue(el, kAXSelectedTextRangeAttribute as CFString, rangeVal) == .success {
          postKeyEvent(pid: pid, keyCode: 51, down: true, flags: 0, foreground: false)
          postKeyEvent(pid: pid, keyCode: 51, down: false, flags: 0, foreground: false)
          usleep(15_000)
        } else {
          postKeyEvent(pid: pid, keyCode: 0, down: true, flags: 0x100000, foreground: false)
          postKeyEvent(pid: pid, keyCode: 0, down: false, flags: 0x100000, foreground: false)
          usleep(15_000)
          postKeyEvent(pid: pid, keyCode: 51, down: true, flags: 0, foreground: false)
          postKeyEvent(pid: pid, keyCode: 51, down: false, flags: 0, foreground: false)
          usleep(15_000)
        }
      } else {
        postKeyEvent(pid: pid, keyCode: 0, down: true, flags: 0x100000, foreground: false)
        postKeyEvent(pid: pid, keyCode: 0, down: false, flags: 0x100000, foreground: false)
        usleep(15_000)
        postKeyEvent(pid: pid, keyCode: 51, down: true, flags: 0, foreground: false)
        postKeyEvent(pid: pid, keyCode: 51, down: false, flags: 0, foreground: false)
        usleep(15_000)
      }
    } else {
      postKeyEvent(pid: pid, keyCode: 0, down: true, flags: 0x100000, foreground: foreground)
      postKeyEvent(pid: pid, keyCode: 0, down: false, flags: 0x100000, foreground: foreground)
      usleep(15_000)
      postKeyEvent(pid: pid, keyCode: 51, down: true, flags: 0, foreground: foreground)
      postKeyEvent(pid: pid, keyCode: 51, down: false, flags: 0, foreground: foreground)
      usleep(15_000)
    }
  }

  postUnicodeString(pid: pid, text: text, foreground: foreground)
  return ["ok": true, "route": foreground ? "macos_cgevent_unicode" : "macos_cgevent_pid_unicode"]
}

func keyOp(_ req: [String: Any]) -> [String: Any] {
  let pid = (req["pid"] as? Int) ?? 0
  let rawKeyCode = (req["keyCode"] as? Int) ?? 0
  guard rawKeyCode >= 0 && rawKeyCode <= Int(UInt16.max) else {
    return ["ok": false, "error": "Invalid macOS keyCode: \(rawKeyCode)"]
  }
  let keyCode = CGKeyCode(UInt16(rawKeyCode))
  let rawFlags = (req["flags"] as? Int) ?? 0
  let flags = UInt64(clamping: max(0, rawFlags))
  let delivery = (req["delivery"] as? String) ?? "background"
  let foreground = (delivery == "foreground")
  if foreground { activatePid(pid) }
  postKeyEvent(pid: pid, keyCode: keyCode, down: true, flags: flags, foreground: foreground)
  usleep(15_000)
  postKeyEvent(pid: pid, keyCode: keyCode, down: false, flags: flags, foreground: foreground)
  return ["ok": true, "route": foreground ? "macos_cgevent_key" : "macos_cgevent_pid_key"]
}

func scrollOp(_ req: [String: Any]) -> [String: Any] {
  let pid = (req["pid"] as? Int) ?? 0
  let windowId = (req["windowId"] as? Int) ?? 0
  let title = (req["title"] as? String) ?? ""
  let x = (req["x"] as? Double) ?? 0
  let y = (req["y"] as? Double) ?? 0
  let deltaY = (req["deltaY"] as? Int) ?? 0
  let deltaX = (req["deltaX"] as? Int) ?? 0
  let delivery = (req["delivery"] as? String) ?? "background"
  let foreground = (delivery == "foreground")
  let pt = CGPoint(x: x, y: y)

  if !foreground, let win = resolveTargetAxWindow(pid: pid, windowId: windowId, title: title) {
    var vBars: [(el: AXUIElement, areaFrame: CGRect?)] = []
    var hBars: [(el: AXUIElement, areaFrame: CGRect?)] = []
    var q: [(el: AXUIElement, scrollAreaFrame: CGRect?)] = [(win, nil)]
    var seen = 0
    while !q.isEmpty && seen < 500 {
      let cur = q.removeFirst()
      seen += 1
      let role = axString(cur.el, kAXRoleAttribute) ?? ""
      let nextAreaFrame = role == "AXScrollArea" ? (axFrame(cur.el) ?? cur.scrollAreaFrame) : cur.scrollAreaFrame
      if role == "AXScrollBar" {
        let orient = axString(cur.el, kAXOrientationAttribute) ?? ""
        let hitFrame = nextAreaFrame ?? axFrame(cur.el)
        if orient == "AXVerticalOrientation" { vBars.append((cur.el, hitFrame)) }
        if orient == "AXHorizontalOrientation" { hBars.append((cur.el, hitFrame)) }
      }
      if let kids = axAttr(cur.el, kAXChildrenAttribute) as? [AXUIElement] {
        for k in kids { q.append((k, nextAreaFrame)) }
      }
    }
    let pickBar: ([(el: AXUIElement, areaFrame: CGRect?)]) -> AXUIElement? = { bars in
      return bars.first(where: { $0.areaFrame?.contains(pt) == true })?.el ?? bars.first?.el
    }
    var usedAxScroll = false
    if deltaY != 0, let vs = pickBar(vBars) {
      var settable: DarwinBoolean = false
      if AXUIElementIsAttributeSettable(vs, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue {
        let curVal = (axAttr(vs, kAXValueAttribute) as? NSNumber)?.doubleValue ?? 0.0
        let nextVal = min(1.0, max(0.0, curVal + (Double(-deltaY) / 400.0)))
        if AXUIElementSetAttributeValue(vs, kAXValueAttribute as CFString, NSNumber(value: nextVal)) == .success {
          usedAxScroll = true
        }
      }
    }
    if deltaX != 0, let hs = pickBar(hBars) {
      var settable: DarwinBoolean = false
      if AXUIElementIsAttributeSettable(hs, kAXValueAttribute as CFString, &settable) == .success && settable.boolValue {
        let curVal = (axAttr(hs, kAXValueAttribute) as? NSNumber)?.doubleValue ?? 0.0
        let nextVal = min(1.0, max(0.0, curVal + (Double(-deltaX) / 400.0)))
        if AXUIElementSetAttributeValue(hs, kAXValueAttribute as CFString, NSNumber(value: nextVal)) == .success {
          usedAxScroll = true
        }
      }
    }
    if usedAxScroll {
      return ["ok": true, "route": "macos_ax_scroll"]
    }
  }

  if foreground {
    activatePid(pid)
    postMouseEvent(pid: pid, windowId: windowId, type: .mouseMoved, pt: pt, button: .left, clickState: 0, flags: 0, foreground: true)
  }
  if let scr = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: Int32(clamping: deltaY), wheel2: Int32(clamping: deltaX), wheel3: 0) {
    scr.location = pt
    if foreground {
      scr.post(tap: .cghidEventTap)
    } else {
      if windowId > 0 {
        scr.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(windowId))
        scr.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(windowId))
      }
      scr.postToPid(pid_t(pid))
    }
  }
  return ["ok": true, "route": foreground ? "macos_cgevent_scroll" : "macos_cgevent_pid_scroll"]
}

func dragOp(_ req: [String: Any]) -> [String: Any] {
  let pid = (req["pid"] as? Int) ?? 0
  let windowId = (req["windowId"] as? Int) ?? 0
  let fromX = (req["fromX"] as? Double) ?? 0
  let fromY = (req["fromY"] as? Double) ?? 0
  let toX = (req["toX"] as? Double) ?? 0
  let toY = (req["toY"] as? Double) ?? 0
  let delivery = (req["delivery"] as? String) ?? "background"
  let foreground = (delivery == "foreground")

  if foreground { activatePid(pid) }
  let p1 = CGPoint(x: fromX, y: fromY)
  if foreground {
    postMouseEvent(pid: pid, windowId: windowId, type: .mouseMoved, pt: p1, button: .left, clickState: 0, flags: 0, foreground: true)
  }
  postMouseEvent(pid: pid, windowId: windowId, type: .leftMouseDown, pt: p1, button: .left, clickState: 1, flags: 0, foreground: foreground)
  for i in 1...8 {
    let cx = fromX + ((toX - fromX) * Double(i)) / 8.0
    let cy = fromY + ((toY - fromY) * Double(i)) / 8.0
    postMouseEvent(pid: pid, windowId: windowId, type: .leftMouseDragged, pt: CGPoint(x: cx, y: cy), button: .left, clickState: 1, flags: 0, foreground: foreground)
    usleep(10_000)
  }
  postMouseEvent(pid: pid, windowId: windowId, type: .leftMouseUp, pt: CGPoint(x: toX, y: toY), button: .left, clickState: 1, flags: 0, foreground: foreground)
  return ["ok": true, "route": foreground ? "macos_cgevent_drag" : "macos_cgevent_pid_drag"]
}

func writeJson(_ obj: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
        let str = String(data: data, encoding: .utf8) else { return }
  print(str)
  fflush(stdout)
}

writeJson(["ready": true, "pid": Int(ProcessInfo.processInfo.processIdentifier)])

while let line = readLine(strippingNewline: true) {
  let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
  if trimmed.isEmpty { continue }
  var reqId = 0
  do {
    guard let data = trimmed.data(using: .utf8),
          let req = try JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] else {
      continue
    }
    reqId = (req["id"] as? Int) ?? 0
    let op = (req["op"] as? String) ?? ""
    var result: [String: Any] = [:]
    switch op {
    case "health":
      let ax = AXIsProcessTrusted()
      let scr = CGPreflightScreenCaptureAccess()
      result = [
        "ok": ax || scr,
        "accessibilityGranted": ax,
        "screenRecordingGranted": scr,
        "pid": Int(ProcessInfo.processInfo.processIdentifier),
      ]
    case "windows":
      let inc = (req["includeOffscreen"] as? Bool) ?? true
      let extraRaw = (req["customBlocked"] as? String) ?? ""
      let extra = extraRaw.split(separator: ",").map { String($0) }
      result = ["windows": listWindowsOp(includeOffscreen: inc, extraBlockedTokens: extra)]
    case "see":
      result = seeOp(req)
    case "click":
      result = clickOp(req)
    case "type":
      result = typeOp(req)
    case "key":
      result = keyOp(req)
    case "scroll":
      result = scrollOp(req)
    case "drag":
      result = dragOp(req)
    default:
      writeJson(["id": reqId, "ok": false, "error": "Unknown macOS CUA op: \(op)"])
      continue
    }
    if (result["ok"] as? Bool) == false {
      let msg = (result["error"] as? String) ?? "macOS CUA operation failed"
      writeJson(["id": reqId, "ok": false, "error": msg])
    } else {
      writeJson(["id": reqId, "ok": true, "result": result])
    }
  } catch {
    writeJson(["id": reqId, "ok": false, "error": error.localizedDescription])
  }
}
`;
}
