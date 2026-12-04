export type ComputerUseTargetKind = "cloud_computer" | "gvisor_sandbox" | "home_computer";

export type DesktopAction =
  | { type: "click" | "double_click" | "right_click" | "move"; x: number; y: number }
  | { type: "drag"; fromX: number; fromY: number; toX: number; toY: number }
  | { type: "type"; text: string }
  | { type: "key"; keys: string }
  | { type: "scroll"; x: number; y: number; direction: "up" | "down" | "left" | "right"; amount: number }
  | { type: "open_url"; url: string }
  | { type: "wait"; ms: number };

export const CUA_JSON_PREFIX = "HIVRA_CUA_JSON ";
export const DEFAULT_MAX_WIDTH = 1280;
export const MAX_RAW_IMAGE_BYTES = 135_000;
export const GVISOR_MAX_RAW_IMAGE_BYTES = 42_000;
export const MAX_DATA_URL_CHARS = 240_000;
export const DATA_IMAGE_PATTERN = /^data:image\/(?:jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=]+$/i;

const MIN_MAX_WIDTH = 480;
const HARD_MAX_WIDTH = 1440;
const MAX_TYPE_CHARS = 1000;
export const MAX_COORD = 10_000;

const ALLOWED_MODIFIERS = new Set(["ctrl", "control", "alt", "shift", "super", "meta", "cmd", "command"]);
const ALLOWED_NAMED_KEYS = new Set([
  "Return",
  "Enter",
  "Escape",
  "Tab",
  "BackSpace",
  "Delete",
  "space",
  "Up",
  "Down",
  "Left",
  "Right",
  "Home",
  "End",
  "Page_Up",
  "Page_Down",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
]);

const CANONICAL_KEYS: Record<string, string> = {
  return: "Return",
  enter: "Return",
  esc: "Escape",
  escape: "Escape",
  tab: "Tab",
  backspace: "BackSpace",
  delete: "Delete",
  del: "Delete",
  space: "space",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  page_up: "Page_Up",
  pagedown: "Page_Down",
  page_down: "Page_Down",
};

const BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata",
  "instance-data",
]);

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".home",
  ".home.arpa",
  ".intranet",
  ".corp",
  ".svc",
  ".cluster.local",
  ".nip.io",
  ".sslip.io",
  ".xip.io",
  ".localtest.me",
  ".lvh.me",
  ".vcap.me",
  ".traefik.me",
];

const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const NUMERIC_OR_HEX_HOST = /^(?:0x[0-9a-f]+|\d+)$/i;

function isDisallowedOpenHost(host: string): boolean {
  if (!host || host.endsWith(".") || host.includes("..")) return true;
  if (host.startsWith("[") || host.includes(":")) return true;
  if (BLOCKED_HOSTS.has(host)) return true;
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (host.endsWith(suffix)) return true;
  }
  if (NUMERIC_OR_HEX_HOST.test(host)) return true;
  if (IPV4_LITERAL.test(host)) {
    const parts = host.split(".").map(Number);
    if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    const [a, b] = parts;
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
    return true;
  }
  const labels = host.split(".");
  if (labels.length < 2 || labels.some((l) => !l)) return true;
  return false;
}

function parseCoord(raw: unknown): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  const n = Math.round(raw);
  if (n < 0 || n > MAX_COORD) return null;
  return n;
}

export function normalizeSafeKeyCombo(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return null;
  const parts = trimmed.split("+").map((p) => p.trim());
  if (parts.length === 0 || parts.length > 4 || parts.some((p) => !p)) return null;
  const out: string[] = [];
  const seenMods = new Set<string>();
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    const lower = part.toLowerCase();
    const isLast = i === parts.length - 1;
    if (!isLast) {
      if (!ALLOWED_MODIFIERS.has(lower)) return null;
      const canonMod =
        lower === "control"
          ? "ctrl"
          : lower === "command" || lower === "cmd" || lower === "meta"
            ? "super"
            : lower;
      if (seenMods.has(canonMod)) return null;
      seenMods.add(canonMod);
      out.push(canonMod);
      continue;
    }
    if (CANONICAL_KEYS[lower]) {
      out.push(CANONICAL_KEYS[lower]);
    } else if (/^f(?:[1-9]|1[0-2])$/i.test(part)) {
      out.push(part.toUpperCase());
    } else if (ALLOWED_NAMED_KEYS.has(part)) {
      out.push(part);
    } else if (/^[A-Za-z0-9]$/.test(part)) {
      out.push(part.toLowerCase());
    } else {
      return null;
    }
  }
  return out.join("+");
}

export function parseSafeOpenUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 1000 || /[\r\n\u0000]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    if (parsed.username || parsed.password) return null;
    if (isDisallowedOpenHost(parsed.hostname.toLowerCase())) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function parseDesktopAction(raw: unknown): { ok: true; action: DesktopAction } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "invalid_desktop_action" };
  }
  const rec = raw as Record<string, unknown>;
  const type = rec.type;
  if (type === "click" || type === "double_click" || type === "right_click" || type === "move") {
    const x = parseCoord(rec.x);
    const y = parseCoord(rec.y);
    if (x === null || y === null) return { ok: false, error: "invalid_coordinates" };
    return { ok: true, action: { type, x, y } };
  }
  if (type === "drag") {
    const fromX = parseCoord(rec.fromX);
    const fromY = parseCoord(rec.fromY);
    const toX = parseCoord(rec.toX);
    const toY = parseCoord(rec.toY);
    if (fromX === null || fromY === null || toX === null || toY === null) {
      return { ok: false, error: "invalid_coordinates" };
    }
    return { ok: true, action: { type: "drag", fromX, fromY, toX, toY } };
  }
  if (type === "type") {
    if (typeof rec.text !== "string") return { ok: false, error: "invalid_text" };
    let clean = "";
    for (let i = 0; i < rec.text.length; i += 1) {
      const code = rec.text.charCodeAt(i);
      if (code === 9 || code === 10 || code >= 32) clean += rec.text[i];
    }
    if (!clean || clean.length > MAX_TYPE_CHARS) return { ok: false, error: "invalid_text" };
    return { ok: true, action: { type: "type", text: clean } };
  }
  if (type === "key") {
    const keys = normalizeSafeKeyCombo(rec.keys);
    if (!keys) return { ok: false, error: "invalid_key_combo" };
    return { ok: true, action: { type: "key", keys } };
  }
  if (type === "scroll") {
    const x = parseCoord(rec.x);
    const y = parseCoord(rec.y);
    const dir = rec.direction;
    if (x === null || y === null) return { ok: false, error: "invalid_coordinates" };
    if (dir !== "up" && dir !== "down" && dir !== "left" && dir !== "right") {
      return { ok: false, error: "invalid_scroll_direction" };
    }
    const rawAmount = typeof rec.amount === "number" && Number.isFinite(rec.amount) ? Math.round(rec.amount) : 3;
    const amount = Math.min(20, Math.max(1, rawAmount));
    return { ok: true, action: { type: "scroll", x, y, direction: dir, amount } };
  }
  if (type === "open_url") {
    const url = parseSafeOpenUrl(rec.url);
    if (!url) return { ok: false, error: "invalid_url" };
    return { ok: true, action: { type: "open_url", url } };
  }
  if (type === "wait") {
    const rawMs = typeof rec.ms === "number" && Number.isFinite(rec.ms) ? Math.round(rec.ms) : 1000;
    const ms = Math.min(5000, Math.max(100, rawMs));
    return { ok: true, action: { type: "wait", ms } };
  }
  return { ok: false, error: "unsupported_desktop_action" };
}

export function parseTargetKind(raw: unknown): ComputerUseTargetKind | null {
  if (raw === "cloud_computer" || raw === "gvisor_sandbox" || raw === "home_computer") return raw;
  return null;
}

export function parseMaxWidth(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return DEFAULT_MAX_WIDTH;
  return Math.min(HARD_MAX_WIDTH, Math.max(MIN_MAX_WIDTH, Math.round(raw)));
}

export function parseCuaGuestJson(stdout: string): Record<string, unknown> | null {
  const lines = stdout.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith(CUA_JSON_PREFIX)) continue;
    try {
      const parsed = JSON.parse(line.slice(CUA_JSON_PREFIX.length));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export const CUA_CAPTURE_PY = String.raw`import base64,glob,json,os,platform,shutil,struct,subprocess,sys,tempfile
P="HIVRA_CUA_JSON "
def out(d):
 print(P+json.dumps(d,separators=(",",":")),flush=True);sys.exit(0)
def dims(b):
 if b[:8]==b"\x89PNG\r\n\x1a\n" and len(b)>=24:return struct.unpack(">II",b[16:24])
 i=2
 if b[:2]==b"\xff\xd8":
  while i+4<len(b):
   while i<len(b) and b[i]!=0xff:i+=1
   while i<len(b) and b[i]==0xff:i+=1
   if i>=len(b):break
   m=b[i];i+=1
   if m in (0xd8,0xd9,0x01) or 0xd0<=m<=0xd7:continue
   if i+2>len(b):break
   ln=struct.unpack(">H",b[i:i+2])[0]
   if ln<2:break
   if m in (0xc0,0xc1,0xc2,0xc3) and i+7<len(b):
    h,w=struct.unpack(">HH",b[i+3:i+7]);return w,h
   i+=ln
 return 0,0
def x_ok(env):
 if shutil.which("xdotool"):
  r=subprocess.run(["xdotool","getdisplaygeometry"],env=env,capture_output=True,timeout=3)
  if r.returncode==0:return True
 if shutil.which("xdpyinfo"):
  r=subprocess.run(["xdpyinfo"],env=env,capture_output=True,timeout=3)
  if r.returncode==0:return True
 return not shutil.which("xdotool") and not shutil.which("xdpyinfo")
def det():
 e=os.environ.copy()
 if platform.system()=="Darwin":return e,"macos","macos"
 u=os.getuid()
 xs=[]
 if e.get("DISPLAY"):xs.append(e["DISPLAY"])
 for p in ("X0","X1","X99"):
  if os.path.exists("/tmp/.X11-unix/"+p):xs.append(":"+p[1:])
 for p in sorted(glob.glob("/tmp/.X11-unix/X*")):
  d=":"+os.path.basename(p)[1:]
  if d not in xs:xs.append(d)
 xauth=""
 if not e.get("XAUTHORITY"):
  for xa in [os.path.expanduser("~/.Xauthority"),f"/run/user/{u}/gdm/Xauthority"]+glob.glob(f"/run/user/{u}/xauth_*"):
   if os.path.exists(xa):xauth=xa;break
 live_x=None
 for d in xs:
  te=e.copy();te["DISPLAY"]=d
  if xauth:te["XAUTHORITY"]=xauth
  if x_ok(te):live_x=(te,d);break
 if live_x and shutil.which("xdotool"):
  return live_x[0],"x11",live_x[1]
 for rd in (e.get("XDG_RUNTIME_DIR",""),f"/run/user/{u}","/tmp/runtime-ubuntu"):
  if not rd or not os.path.isdir(rd):continue
  try:
   if os.stat(rd).st_uid!=u:continue
  except OSError:continue
  wd=e.get("WAYLAND_DISPLAY","")
  if wd and os.path.exists(os.path.join(rd,wd)) and shutil.which("grim"):
   e["XDG_RUNTIME_DIR"]=rd;return e,"wayland",wd
  for s in sorted(glob.glob(os.path.join(rd,"wayland-*"))):
   bn=os.path.basename(s)
   if not bn.endswith(".lock") and shutil.which("grim"):
    e["XDG_RUNTIME_DIR"]=rd;e["WAYLAND_DISPLAY"]=bn;return e,"wayland",bn
 if live_x:return live_x[0],"x11",live_x[1]
 return e,None,None
def mac_logical():
 try:
  r=subprocess.run(["/usr/bin/osascript","-l","JavaScript","-e","ObjC.import('AppKit');var sc=$.NSScreen.screens;if(sc&&sc.count>0){var f=sc.objectAtIndex(0).frame;f.size.width+' '+f.size.height}"],capture_output=True,text=True,timeout=5)
  ps=r.stdout.strip().split()
  if r.returncode==0 and len(ps)==2:return int(float(ps[0])),int(float(ps[1]))
 except Exception:pass
 return 0,0
try:
 c=json.loads(sys.argv[1]) if len(sys.argv)>1 else {}
 mw=int(c.get("maxWidth",1280));mb=int(c.get("maxBytes",135000))
 env,k,disp=det()
 if not k:out({"ok":False,"error":"no_desktop_display","hint":"No active desktop display found on this computer."})
 tdir=tempfile.mkdtemp(prefix="hivra-cua-")
 tmp=os.path.join(tdir,"out.jpg");rtmp=os.path.join(tdir,"raw.png");tmp2=os.path.join(tdir,"out2.jpg")
 sw=sh=0;win="";mime="image/jpeg"
 try:
  if k=="macos":
   r=subprocess.run(["/usr/sbin/screencapture","-x","-t","jpg",tmp],capture_output=True,timeout=15)
   if r.returncode!=0 or not os.path.exists(tmp):out({"ok":False,"error":"capture_failed","hint":r.stderr.decode("utf8","ignore")[:220]})
   raw=open(tmp,"rb").read();pw,ph=dims(raw);sw,sh=mac_logical()
   if not sw:sw,sh=pw,ph
   for w,q in ((mw,65),(1024,52),(800,42),(640,35)):
    args=["/usr/bin/sips","-s","formatOptions",str(q)]
    if max(pw,ph)>w:args+=["-Z",str(w)]
    args.append(tmp)
    subprocess.run(args,capture_output=True,timeout=10)
    raw=open(tmp,"rb").read()
    if len(raw)<=mb:break
  else:
   if k=="wayland" and shutil.which("grim"):cmd=["grim","-t","jpeg","-q","65",tmp]
   elif shutil.which("import"):cmd=["import","-window","root",rtmp]
   elif shutil.which("scrot"):cmd=["scrot","-o",rtmp]
   elif shutil.which("ffmpeg"):cmd=["ffmpeg","-y","-f","x11grab","-i",disp,"-frames:v","1",rtmp]
   else:out({"ok":False,"error":"capture_tool_missing","hint":"Install grim, import, scrot, or ffmpeg to capture desktop screens."})
   r=subprocess.run(cmd,env=env,capture_output=True,timeout=15)
   if r.returncode!=0:out({"ok":False,"error":"capture_failed","hint":r.stderr.decode("utf8","ignore")[:220]})
   if k=="x11" and shutil.which("xdotool"):
    g=subprocess.run(["xdotool","getdisplaygeometry"],env=env,capture_output=True,text=True,timeout=5)
    ps=g.stdout.strip().split()
    if g.returncode==0 and len(ps)==2 and ps[0].isdigit() and ps[1].isdigit():sw,sh=int(ps[0]),int(ps[1])
    aw=subprocess.run(["xdotool","getactivewindow","getwindowname"],env=env,capture_output=True,text=True,timeout=5)
    if aw.returncode==0:win=aw.stdout.strip()[:120]
   src=tmp if os.path.exists(tmp) else rtmp
   raw=open(src,"rb").read()
   if not sw:sw,sh=dims(raw)
   conv=False
   try:
    from PIL import Image
    im=Image.open(src).convert("RGB")
    if not sw:sw,sh=im.size
    for w,q in ((mw,68),(1024,52),(800,40),(640,32)):
     im2=im.copy()
     if im2.width>w:im2.thumbnail((w,int(im2.height*w/im2.width)))
     im2.save(tmp2,"JPEG",quality=q,optimize=True);raw=open(tmp2,"rb").read();conv=True
     if len(raw)<=mb:break
   except Exception:
    if shutil.which("convert"):
     for w,q in ((mw,68),(1024,52),(800,40),(640,32)):
      subprocess.run(["convert",src,"-resize",f"{w}x>","-quality",str(q),tmp2],capture_output=True,timeout=10)
      if os.path.exists(tmp2):
       raw=open(tmp2,"rb").read();conv=True
       if len(raw)<=mb:break
    elif shutil.which("ffmpeg"):
     for w,q in ((mw,"6"),(800,"10"),(640,"14")):
      subprocess.run(["ffmpeg","-y","-i",src,"-vf",f"scale=min(iw\\,{w}):-2","-q:v",q,tmp2],capture_output=True,timeout=10)
      if os.path.exists(tmp2):
       raw=open(tmp2,"rb").read();conv=True
       if len(raw)<=mb:break
   mime="image/jpeg" if conv or src==tmp else "image/png"
  if len(raw)>mb:out({"ok":False,"error":"screenshot_too_large","hint":f"Compressed frame was {len(raw)} bytes (limit {mb})."})
  iw,ih=dims(raw)
  if not iw:iw,ih=sw,sh
  out({"ok":True,"imageDataUrl":f"data:{mime};base64,"+base64.b64encode(raw).decode("ascii"),"screenWidth":sw,"screenHeight":sh,"imageWidth":iw,"imageHeight":ih,"display":f"{k}:{disp}","activeWindow":win,"bytes":len(raw)})
 finally:
  shutil.rmtree(tdir,ignore_errors=True)
except Exception as ex:
 out({"ok":False,"error":"capture_failed","hint":str(ex)[:220]})`;

export const CUA_ACTION_PY = String.raw`import glob,json,os,platform,shutil,subprocess,sys,time
P="HIVRA_CUA_JSON "
def out(d):
 print(P+json.dumps(d,separators=(",",":")),flush=True);sys.exit(0)
def x_ok(env):
 if shutil.which("xdotool"):
  r=subprocess.run(["xdotool","getdisplaygeometry"],env=env,capture_output=True,timeout=3)
  if r.returncode==0:return True
 return not shutil.which("xdotool")
def det():
 e=os.environ.copy()
 if platform.system()=="Darwin":return e,"macos","macos"
 u=os.getuid()
 xs=[]
 if e.get("DISPLAY"):xs.append(e["DISPLAY"])
 for p in ("X0","X1","X99"):
  if os.path.exists("/tmp/.X11-unix/"+p):xs.append(":"+p[1:])
 for p in sorted(glob.glob("/tmp/.X11-unix/X*")):
  d=":"+os.path.basename(p)[1:]
  if d not in xs:xs.append(d)
 xauth=""
 if not e.get("XAUTHORITY"):
  for xa in [os.path.expanduser("~/.Xauthority"),f"/run/user/{u}/gdm/Xauthority"]+glob.glob(f"/run/user/{u}/xauth_*"):
   if os.path.exists(xa):xauth=xa;break
 live_x=None
 for d in xs:
  te=e.copy();te["DISPLAY"]=d
  if xauth:te["XAUTHORITY"]=xauth
  if x_ok(te):live_x=(te,d);break
 if live_x and shutil.which("xdotool"):return live_x[0],"x11",live_x[1]
 for rd in (e.get("XDG_RUNTIME_DIR",""),f"/run/user/{u}","/tmp/runtime-ubuntu"):
  if not rd or not os.path.isdir(rd):continue
  try:
   if os.stat(rd).st_uid!=u:continue
  except OSError:continue
  wd=e.get("WAYLAND_DISPLAY","")
  if wd and os.path.exists(os.path.join(rd,wd)):e["XDG_RUNTIME_DIR"]=rd;return e,"wayland",wd
  for s in sorted(glob.glob(os.path.join(rd,"wayland-*"))):
   bn=os.path.basename(s)
   if not bn.endswith(".lock"):e["XDG_RUNTIME_DIR"]=rd;e["WAYLAND_DISPLAY"]=bn;return e,"wayland",bn
 if live_x:return live_x[0],"x11",live_x[1]
 return e,None,None
def size(env,k):
 if k=="x11" and shutil.which("xdotool"):
  g=subprocess.run(["xdotool","getdisplaygeometry"],env=env,capture_output=True,text=True,timeout=5)
  ps=g.stdout.strip().split()
  if g.returncode==0 and len(ps)==2 and ps[0].isdigit() and ps[1].isdigit():return int(ps[0]),int(ps[1])
 if k=="macos":
  r=subprocess.run(["/usr/bin/osascript","-l","JavaScript","-e","ObjC.import('AppKit');var sc=$.NSScreen.screens;if(sc&&sc.count>0){var f=sc.objectAtIndex(0).frame;f.size.width+' '+f.size.height}"],capture_output=True,text=True,timeout=5)
  ps=r.stdout.strip().split()
  if r.returncode==0 and len(ps)==2:return int(float(ps[0])),int(float(ps[1]))
 return 0,0
def sc(x,y,iw,ih,sw,sh):
 if iw and ih and sw and sh:
  return max(0,min(sw-1,round(x*sw/iw))),max(0,min(sh-1,round(y*sh/ih)))
 if sw and sh:
  return max(0,min(sw-1,int(x))),max(0,min(sh-1,int(y)))
 return int(x),int(y)
try:
 req=json.loads(sys.argv[1]);act=req["action"];t=act["type"]
 iw=int(req.get("imageWidth") or 0);ih=int(req.get("imageHeight") or 0)
 env,k,disp=det()
 if t=="wait":
  time.sleep(max(0.1,min(5.0,int(act.get("ms",1000))/1000.0)))
  out({"ok":True,"action":t,"display":f"{k}:{disp}" if k else "none"})
 if not k:out({"ok":False,"error":"no_desktop_display","hint":"No active desktop display found on this computer."})
 sw,sh=size(env,k)
 if t=="open_url":
  u=act["url"]
  if k=="macos":subprocess.Popen(["/usr/bin/open",u],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  else:
   br=next((b for b in ("google-chrome","chromium","chromium-browser","firefox","xdg-open") if shutil.which(b)),None)
   if not br:out({"ok":False,"error":"desktop_browser_missing","hint":"No browser launcher found on this computer."})
   subprocess.Popen([br,u],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)
  time.sleep(1.2);out({"ok":True,"action":t,"display":f"{k}:{disp}"})
 mx=my=None
 if k=="x11":
  if not shutil.which("xdotool"):out({"ok":False,"error":"desktop_input_unavailable","hint":"xdotool is not installed on this computer."})
  if t in ("click","double_click","right_click","move"):
   mx,my=sc(act["x"],act["y"],iw,ih,sw,sh);cmd=["xdotool","mousemove","--sync",str(mx),str(my)]
   if t=="click":cmd+=["click","1"]
   elif t=="double_click":cmd+=["click","--repeat","2","--delay","80","1"]
   elif t=="right_click":cmd+=["click","3"]
  elif t=="drag":
   x1,y1=sc(act["fromX"],act["fromY"],iw,ih,sw,sh);mx,my=sc(act["toX"],act["toY"],iw,ih,sw,sh)
   cmd=["xdotool","mousemove","--sync",str(x1),str(y1),"mousedown","1","mousemove","--sync",str(mx),str(my),"mouseup","1"]
  elif t=="type":cmd=["xdotool","type","--clearmodifiers","--delay","12","--",act["text"]]
  elif t=="key":cmd=["xdotool","key","--clearmodifiers","--",act["keys"]]
  elif t=="scroll":
   mx,my=sc(act["x"],act["y"],iw,ih,sw,sh);btn={"up":"4","down":"5","left":"6","right":"7"}[act["direction"]]
   cmd=["xdotool","mousemove","--sync",str(mx),str(my),"click","--repeat",str(act.get("amount",3)),btn]
  else:out({"ok":False,"error":"unsupported_desktop_action"})
  r=subprocess.run(cmd,env=env,capture_output=True,text=True,timeout=15)
  if r.returncode!=0:out({"ok":False,"error":"desktop_action_failed","hint":r.stderr.strip()[:220]})
  time.sleep(0.35);out({"ok":True,"action":t,"display":f"x11:{disp}","mappedX":mx,"mappedY":my})
 if k=="wayland":
  if t=="type" and shutil.which("wtype"):
   r=subprocess.run(["wtype","--",act["text"]],env=env,capture_output=True,text=True,timeout=15)
   if r.returncode!=0:out({"ok":False,"error":"desktop_action_failed","hint":r.stderr.strip()[:220]})
   out({"ok":True,"action":t,"display":f"wayland:{disp}"})
  out({"ok":False,"error":"desktop_input_unavailable","hint":"Wayland desktop input requires xdotool/XWayland or wtype."})
 if k=="macos":
  if t in ("click","double_click","right_click","move","drag","scroll") and (not sw or not sh):
   out({"ok":False,"error":"desktop_input_unavailable","hint":"macOS primary display is locked or unavailable."})
  if t in ("click","double_click","right_click","move"):
   mx,my=sc(act["x"],act["y"],iw,ih,sw,sh)
   if shutil.which("cliclick"):
    op={"click":"c","double_click":"dc","right_click":"rc","move":"m"}[t]
    r=subprocess.run(["cliclick",f"{op}:{mx},{my}"],capture_output=True,text=True,timeout=15)
   else:
    j=f"ObjC.import('CoreGraphics');var p=$.CGPointMake({mx},{my});"
    if t=="move":j+="$.CGEventPost(0,$.CGEventCreateMouseEvent(null,5,p,0));"
    elif t=="right_click":j+="$.CGEventPost(0,$.CGEventCreateMouseEvent(null,3,p,1));$.CGEventPost(0,$.CGEventCreateMouseEvent(null,4,p,1));"
    elif t=="double_click":j+="for(var c=1;c<=2;c++){var d=$.CGEventCreateMouseEvent(null,1,p,0);$.CGEventSetIntegerValueField(d,1,c);$.CGEventPost(0,d);var u=$.CGEventCreateMouseEvent(null,2,p,0);$.CGEventSetIntegerValueField(u,1,c);$.CGEventPost(0,u);}"
    else:j+="$.CGEventPost(0,$.CGEventCreateMouseEvent(null,1,p,0));$.CGEventPost(0,$.CGEventCreateMouseEvent(null,2,p,0));"
    r=subprocess.run(["/usr/bin/osascript","-l","JavaScript","-e",j],capture_output=True,text=True,timeout=15)
  elif t=="drag":
   x1,y1=sc(act["fromX"],act["fromY"],iw,ih,sw,sh);mx,my=sc(act["toX"],act["toY"],iw,ih,sw,sh)
   j=f"ObjC.import('CoreGraphics');var a=$.CGPointMake({x1},{y1}),b=$.CGPointMake({mx},{my});$.CGEventPost(0,$.CGEventCreateMouseEvent(null,1,a,0));$.CGEventPost(0,$.CGEventCreateMouseEvent(null,6,b,0));$.CGEventPost(0,$.CGEventCreateMouseEvent(null,2,b,0));"
   r=subprocess.run(["/usr/bin/osascript","-l","JavaScript","-e",j],capture_output=True,text=True,timeout=15)
  elif t=="type":
   r=subprocess.run(["/usr/bin/osascript","-e",'on run argv\ntell application "System Events" to keystroke (item 1 of argv)\nend run',act["text"]],capture_output=True,text=True,timeout=15)
  elif t=="key":
   cm={"Return":36,"Escape":53,"Tab":48,"BackSpace":51,"Delete":117,"space":49,"Up":126,"Down":125,"Left":123,"Right":124,"Home":115,"End":119,"Page_Up":116,"Page_Down":121,"F1":122,"F2":120,"F3":99,"F4":118,"F5":96,"F6":97,"F7":98,"F8":100,"F9":101,"F10":109,"F11":103,"F12":111}
   ps=act["keys"].split("+");ky=ps[-1];ms=ps[:-1]
   mp={"ctrl":"control down","alt":"option down","shift":"shift down","super":"command down","meta":"command down"}
   us=(" using {"+", ".join(mp[m] for m in ms if m in mp)+"}") if ms else ""
   st=f"key code {cm[ky]}{us}" if ky in cm else f"keystroke (item 1 of argv){us}"
   r=subprocess.run(["/usr/bin/osascript","-e",f'on run argv\ntell application "System Events" to {st}\nend run',ky],capture_output=True,text=True,timeout=15)
  elif t=="scroll":
   mx,my=sc(act["x"],act["y"],iw,ih,sw,sh);amt=act.get("amount",3)*3
   dy=amt if act["direction"]=="up" else (-amt if act["direction"]=="down" else 0)
   dx=amt if act["direction"]=="left" else (-amt if act["direction"]=="right" else 0)
   j=f"ObjC.import('CoreGraphics');$.CGEventPost(0,$.CGEventCreateMouseEvent(null,5,$.CGPointMake({mx},{my}),0));$.CGEventPost(0,$.CGEventCreateScrollWheelEvent(null,0,2,{dy},{dx}));"
   r=subprocess.run(["/usr/bin/osascript","-l","JavaScript","-e",j],capture_output=True,text=True,timeout=15)
  else:out({"ok":False,"error":"desktop_input_unavailable","hint":"Action not supported on macOS."})
  if r.returncode!=0:out({"ok":False,"error":"desktop_action_failed","hint":r.stderr.strip()[:220]})
  time.sleep(0.35);out({"ok":True,"action":t,"display":"macos:macos","mappedX":mx,"mappedY":my})
except Exception as ex:
 out({"ok":False,"error":"desktop_action_failed","hint":str(ex)[:220]})`;

function sliceUtf8Chunks(text: string, maxBytes: number): string[] {
  const chunks: string[] = [];
  let cur = "";
  let curBytes = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (curBytes + chBytes > maxBytes && cur.length > 0) {
      chunks.push(cur);
      cur = ch;
      curBytes = chBytes;
    } else {
      cur += ch;
      curBytes += chBytes;
    }
  }
  if (cur.length > 0 || chunks.length === 0) chunks.push(cur);
  return chunks;
}

export function buildGuestPythonArgv(script: string, payload: Record<string, unknown>): string[] {
  const payloadJson = JSON.stringify(payload);
  const chunkBytes = 3400;
  const scriptChunks = sliceUtf8Chunks(script, chunkBytes);
  const payloadChunks = sliceUtf8Chunks(payloadJson, chunkBytes);
  if (scriptChunks.length === 1 && payloadChunks.length === 1) {
    return ["python3", "-c", script, payloadJson];
  }
  const nScript = scriptChunks.length;
  return [
    "python3",
    "-c",
    `import sys;n=${nScript};c="".join(sys.argv[1:1+n]);p="".join(sys.argv[1+n:]);sys.argv=[sys.argv[0],p];exec(c)`,
    ...scriptChunks,
    ...payloadChunks,
  ];
}
