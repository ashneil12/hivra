export const CUA_PROGRAM_PY = String.raw`import base64,ctypes,glob,hashlib,json,os,platform,shutil,struct,subprocess,sys,tempfile,time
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
def det_wayland(e,u):
 for rd in (e.get("XDG_RUNTIME_DIR",""),f"/run/user/{u}","/tmp/runtime-ubuntu"):
  if not rd or not os.path.isdir(rd):continue
  try:
   if os.stat(rd).st_uid!=u:continue
  except OSError:continue
  wd=e.get("WAYLAND_DISPLAY","")
  if wd and os.path.exists(os.path.join(rd,wd)):
   we=e.copy();we["XDG_RUNTIME_DIR"]=rd;return we,wd
  for s in sorted(glob.glob(os.path.join(rd,"wayland-*"))):
   bn=os.path.basename(s)
   if not bn.endswith(".lock"):
    we=e.copy();we["XDG_RUNTIME_DIR"]=rd;we["WAYLAND_DISPLAY"]=bn;return we,bn
 return None,None
def det_x11(e,u):
 xs=[]
 if e.get("DISPLAY"):xs.append(e["DISPLAY"])
 for p in ("X0","X1","X99"):
  if os.path.exists("/tmp/.X11-unix/"+p):xs.append(":"+p[1:])
 for p in sorted(glob.glob("/tmp/.X11-unix/X*")):
  d=":"+os.path.basename(p)[1:]
  if d not in xs:xs.append(d)
 xauth=""
 if not e.get("XAUTHORITY"):
  for xa in [os.path.expanduser("~/.Xauthority"),f"/run/user/{u}/gdm/Xauthority"]+glob.glob(f"/run/user/{u}/xauth_*")+glob.glob(f"/run/user/{u}/.mutter-Xwaylandauth*"):
   if os.path.exists(xa):xauth=xa;break
 for d in xs:
  te=e.copy();te["DISPLAY"]=d
  if xauth:te["XAUTHORITY"]=xauth
  if x_ok(te):return te,d
 return None,None
def det(prefer_wayland=False):
 e=os.environ.copy()
 if platform.system()=="Darwin":return e,"macos","macos"
 u=os.getuid()
 w_env,w_disp=det_wayland(e,u)
 x_env,x_disp=det_x11(e,u)
 if prefer_wayland and w_env and shutil.which("grim"):return w_env,"wayland",w_disp
 if e.get("XDG_SESSION_TYPE")=="wayland" and w_env and shutil.which("grim") and prefer_wayland:return w_env,"wayland",w_disp
 if x_env and shutil.which("xdotool"):return x_env,"x11",x_disp
 if w_env:return w_env,"wayland",w_disp
 if x_env:return x_env,"x11",x_disp
 return e,None,None
class CGP(ctypes.Structure):
 _fields_=[("x",ctypes.c_double),("y",ctypes.c_double)]
_cg=None
def mac_cg():
 global _cg
 if _cg is not None:return _cg
 cg=ctypes.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
 cf=ctypes.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
 cg.CGMainDisplayID.restype=ctypes.c_uint32
 cg.CGDisplayPixelsWide.argtypes=[ctypes.c_uint32];cg.CGDisplayPixelsWide.restype=ctypes.c_size_t
 cg.CGDisplayPixelsHigh.argtypes=[ctypes.c_uint32];cg.CGDisplayPixelsHigh.restype=ctypes.c_size_t
 cg.CGEventCreateMouseEvent.argtypes=[ctypes.c_void_p,ctypes.c_uint32,CGP,ctypes.c_uint32];cg.CGEventCreateMouseEvent.restype=ctypes.c_void_p
 cg.CGEventCreateKeyboardEvent.argtypes=[ctypes.c_void_p,ctypes.c_uint16,ctypes.c_bool];cg.CGEventCreateKeyboardEvent.restype=ctypes.c_void_p
 cg.CGEventKeyboardSetUnicodeString.argtypes=[ctypes.c_void_p,ctypes.c_ulong,ctypes.c_void_p]
 if hasattr(cg,"CGEventCreateScrollWheelEvent2"):
  cg.CGEventCreateScrollWheelEvent2.argtypes=[ctypes.c_void_p,ctypes.c_uint32,ctypes.c_uint32,ctypes.c_int32,ctypes.c_int32,ctypes.c_int32]
  cg.CGEventCreateScrollWheelEvent2.restype=ctypes.c_void_p
 cg.CGEventCreateScrollWheelEvent.argtypes=[ctypes.c_void_p,ctypes.c_uint32,ctypes.c_uint32,ctypes.c_int32]
 cg.CGEventCreateScrollWheelEvent.restype=ctypes.c_void_p
 cg.CGEventSetIntegerValueField.argtypes=[ctypes.c_void_p,ctypes.c_uint32,ctypes.c_int64]
 cg.CGEventPost.argtypes=[ctypes.c_uint32,ctypes.c_void_p]
 if hasattr(cg,"CGPreflightScreenCaptureAccess"):
  cg.CGPreflightScreenCaptureAccess.restype=ctypes.c_bool
 cf.CFRelease.argtypes=[ctypes.c_void_p]
 _cg=(cg,cf);return _cg
def post_ev(cg,cf,ev):
 if not ev:raise RuntimeError("cg_event_create_failed")
 try:cg.CGEventPost(0,ev)
 finally:cf.CFRelease(ev)
def mac_ax_trusted():
 try:
  app=ctypes.CDLL("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices")
  app.AXIsProcessTrusted.restype=ctypes.c_bool
  return bool(app.AXIsProcessTrusted())
 except Exception:return True
def mac_screen_allowed():
 try:
  cg,_=mac_cg()
  if hasattr(cg,"CGPreflightScreenCaptureAccess"):return bool(cg.CGPreflightScreenCaptureAccess())
 except Exception:pass
 return True
def mac_logical():
 try:
  cg,_=mac_cg();d=cg.CGMainDisplayID();w=int(cg.CGDisplayPixelsWide(d));h=int(cg.CGDisplayPixelsHigh(d))
  if w>0 and h>0:return w,h
 except Exception:pass
 try:
  r=subprocess.run(["/usr/bin/osascript","-l","JavaScript","-e","ObjC.import('AppKit');var sc=$.NSScreen.screens;if(sc&&sc.count>0){var f=sc.objectAtIndex(0).frame;f.size.width+' '+f.size.height}"],capture_output=True,text=True,timeout=5)
  ps=r.stdout.strip().split()
  if r.returncode==0 and len(ps)==2:return int(float(ps[0])),int(float(ps[1]))
 except Exception:pass
 return 0,0
def mac_front_app():
 try:
  r=subprocess.run(["/usr/bin/osascript","-l","JavaScript","-e","ObjC.import('AppKit');var a=$.NSWorkspace.sharedWorkspace.frontmostApplication;a?a.localizedName.js:''"],capture_output=True,text=True,timeout=3)
  if r.returncode==0:return r.stdout.strip()[:120]
 except Exception:pass
 return ""
def screen_size(env,k):
 if k=="x11" and shutil.which("xdotool"):
  g=subprocess.run(["xdotool","getdisplaygeometry"],env=env,capture_output=True,text=True,timeout=5)
  ps=g.stdout.strip().split()
  if g.returncode==0 and len(ps)==2 and ps[0].isdigit() and ps[1].isdigit():return int(ps[0]),int(ps[1])
 if k=="macos":return mac_logical()
 return 0,0
def sc(x,y,iw,ih,sw,sh):
 if iw and ih and sw and sh:return max(0,min(sw-1,round(x*sw/iw))),max(0,min(sh-1,round(y*sh/ih)))
 if sw and sh:return max(0,min(sw-1,int(x))),max(0,min(sh-1,int(y)))
 return int(x),int(y)
def map_region(reg,sw,sh):
 if not reg or not sw or not sh:return None
 riw=int(reg.get("imageWidth") or 0);rih=int(reg.get("imageHeight") or 0)
 min_w=min(64,sw);min_h=min(64,sh)
 rx0=round(reg["x"]*sw/riw) if (riw and rih) else int(reg["x"])
 ry0=round(reg["y"]*sh/rih) if (riw and rih) else int(reg["y"])
 rx1=round((reg["x"]+reg["width"])*sw/riw) if (riw and rih) else int(reg["x"]+reg["width"])
 ry1=round((reg["y"]+reg["height"])*sh/rih) if (riw and rih) else int(reg["y"]+reg["height"])
 x0=max(0,min(sw-min_w,rx0));y0=max(0,min(sh-min_h,ry0))
 x1=max(x0+min_w,min(sw,rx1));y1=max(y0+min_h,min(sh,ry1))
 return (x0,y0,x1-x0,y1-y0)
def capture(mw,mb,reg=None):
 env,k,disp=det(prefer_wayland=True)
 if not k:return {"ok":False,"error":"no_desktop_display","hint":"No active desktop display found on this computer."}
 tdir=tempfile.mkdtemp(prefix="hivra-cua-")
 tmp=os.path.join(tdir,"out.jpg");rtmp=os.path.join(tdir,"raw.png");tmp2=os.path.join(tdir,"out2.jpg")
 sw=sh=0;win="";mime="image/jpeg";crop=None;fhash=""
 try:
  if k=="macos":
   if not mac_screen_allowed():
    return {"ok":False,"error":"capture_failed","hint":"Enable Screen Recording permission for Hivra in macOS System Settings -> Privacy & Security -> Screen Recording."}
   sw,sh=mac_logical();win=mac_front_app();crop=map_region(reg,sw,sh)
   cmd=["/usr/sbin/screencapture","-x"]
   if crop:cmd.append(f"-R{crop[0]},{crop[1]},{crop[2]},{crop[3]}")
   cmd+=["-t","jpg",tmp]
   r=subprocess.run(cmd,capture_output=True,timeout=15)
   if r.returncode!=0 or not os.path.exists(tmp):return {"ok":False,"error":"capture_failed","hint":r.stderr.decode("utf8","ignore")[:220]}
   raw=open(tmp,"rb").read();pw,ph=dims(raw)
   if not sw:sw,sh=pw,ph
   for w,q in ((mw,65),(1024,52),(800,42),(640,35)):
    args=["/usr/bin/sips","-s","formatOptions",str(q)]
    if max(pw,ph)>w:args+=["-Z",str(w)]
    args.append(tmp)
    subprocess.run(args,capture_output=True,timeout=10)
    raw=open(tmp,"rb").read()
    if len(raw)<=mb:break
   fhash=hashlib.sha256(raw).hexdigest()[:16]
  else:
   if k=="wayland" and shutil.which("grim"):cmd=["grim","-t","jpeg","-q","65",tmp]
   elif shutil.which("import"):cmd=["import","-window","root",rtmp]
   elif shutil.which("scrot"):cmd=["scrot","-o",rtmp]
   elif shutil.which("ffmpeg"):cmd=["ffmpeg","-y","-f","x11grab","-i",disp,"-frames:v","1",rtmp]
   else:return {"ok":False,"error":"capture_tool_missing","hint":"Install grim, import, scrot, or ffmpeg to capture desktop screens."}
   r=subprocess.run(cmd,env=env,capture_output=True,timeout=15)
   if r.returncode!=0:return {"ok":False,"error":"capture_failed","hint":r.stderr.decode("utf8","ignore")[:220]}
   if k=="x11" and shutil.which("xdotool"):
    sw,sh=screen_size(env,k)
    aw=subprocess.run(["xdotool","getactivewindow","getwindowname"],env=env,capture_output=True,text=True,timeout=4)
    if aw.returncode==0:win=aw.stdout.strip()[:120]
   src=tmp if os.path.exists(tmp) else rtmp
   raw=open(src,"rb").read()
   if not sw:sw,sh=dims(raw)
   crop=map_region(reg,sw,sh);conv=False
   try:
    from PIL import Image
    im=Image.open(src).convert("RGB")
    if not sw:sw,sh=im.size
    if crop:
     sx=im.width/sw if sw else 1.0;sy=im.height/sh if sh else 1.0
     x0=max(0,min(im.width-1,int(crop[0]*sx)));y0=max(0,min(im.height-1,int(crop[1]*sy)))
     x1=max(x0+1,min(im.width,int((crop[0]+crop[2])*sx)));y1=max(y0+1,min(im.height,int((crop[1]+crop[3])*sy)))
     im=im.crop((x0,y0,x1,y1))
    fhash=hashlib.sha256(im.convert("L").resize((16,16)).tobytes()).hexdigest()[:16]
    for w,q in ((mw,68),(1024,52),(800,40),(640,32)):
     im2=im.copy()
     if im2.width>w:im2.thumbnail((w,int(im2.height*w/im2.width)))
     im2.save(tmp2,"JPEG",quality=q,optimize=True);raw=open(tmp2,"rb").read();conv=True
     if len(raw)<=mb:break
   except Exception:
    if shutil.which("convert"):
     for w,q in ((mw,68),(1024,52),(800,40),(640,32)):
      ca=["convert",src]
      if crop:ca+=["-crop",f"{crop[2]}x{crop[3]}+{crop[0]}+{crop[1]}","+repage"]
      ca+=["-resize",f"{w}x>","-quality",str(q),tmp2]
      subprocess.run(ca,capture_output=True,timeout=10)
      if os.path.exists(tmp2):
       raw=open(tmp2,"rb").read();conv=True
       if len(raw)<=mb:break
    elif shutil.which("ffmpeg"):
     for w,q in ((mw,"6"),(800,"10"),(640,"14")):
      vf=(f"crop={crop[2]}:{crop[3]}:{crop[0]}:{crop[1]}," if crop else "")+f"scale=min(iw\\,{w}):-2"
      subprocess.run(["ffmpeg","-y","-i",src,"-vf",vf,"-q:v",q,tmp2],capture_output=True,timeout=10)
      if os.path.exists(tmp2):
       raw=open(tmp2,"rb").read();conv=True
       if len(raw)<=mb:break
    fhash=hashlib.sha256(raw).hexdigest()[:16]
   mime="image/jpeg" if conv or src==tmp else "image/png"
  if len(raw)>mb:return {"ok":False,"error":"screenshot_too_large","hint":f"Compressed frame was {len(raw)} bytes (limit {mb})."}
  iw,ih=dims(raw)
  if not iw:iw,ih=sw,sh
  res={"ok":True,"imageDataUrl":f"data:{mime};base64,"+base64.b64encode(raw).decode("ascii"),"screenWidth":sw,"screenHeight":sh,"imageWidth":iw,"imageHeight":ih,"display":f"{k}:{disp}","activeWindow":win,"bytes":len(raw),"frameHash":fhash}
  if crop:res.update({"cropOriginX":crop[0],"cropOriginY":crop[1],"cropWidth":crop[2],"cropHeight":crop[3]})
  return res
 finally:
  shutil.rmtree(tdir,ignore_errors=True)
def mac_mouse(t,mx,my):
 cg,cf=mac_cg();pt=CGP(float(mx),float(my))
 post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,5,pt,0))
 if t=="move":return
 time.sleep(0.015)
 if t=="right_click":
  for et in (3,4):
   post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,et,pt,1));time.sleep(0.02)
  return
 cnt=3 if t=="triple_click" else (2 if t=="double_click" else 1)
 for c in range(1,cnt+1):
  d=cg.CGEventCreateMouseEvent(None,1,pt,0)
  if not d:raise RuntimeError("cg_event_create_failed")
  cg.CGEventSetIntegerValueField(d,1,c);post_ev(cg,cf,d);time.sleep(0.025)
  u=cg.CGEventCreateMouseEvent(None,2,pt,0)
  if not u:raise RuntimeError("cg_event_create_failed")
  cg.CGEventSetIntegerValueField(u,1,c);post_ev(cg,cf,u)
  if c<cnt:time.sleep(0.045)
def mac_drag(x1,y1,x2,y2):
 cg,cf=mac_cg();p1=CGP(float(x1),float(y1));p2=CGP(float(x2),float(y2))
 post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,5,p1,0));time.sleep(0.02)
 post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,1,p1,0));time.sleep(0.03)
 n=10
 for i in range(1,n+1):
  px=x1+(x2-x1)*i/n;py=y1+(y2-y1)*i/n
  post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,6,CGP(float(px),float(py)),0));time.sleep(0.016)
 post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,2,p2,0))
def mac_type(text):
 cg,cf=mac_cg()
 def post_kc(kc):
  for dn in (True,False):post_ev(cg,cf,cg.CGEventCreateKeyboardEvent(None,kc,dn))
  time.sleep(0.012)
 i=0
 while i<len(text):
  ch=text[i]
  if ch=="\n":post_kc(36);i+=1;continue
  if ch=="\t":post_kc(48);i+=1;continue
  j=i;units=0
  while j<len(text) and text[j] not in ("\n","\t"):
   u=2 if ord(text[j])>0xFFFF else 1
   if units+u>16 and j>i:break
   units+=u;j+=1
  seg=text[i:j].encode("utf-16-le");n=len(seg)//2
  buf=(ctypes.c_ubyte*len(seg)).from_buffer_copy(seg)
  for dn in (True,False):
   ev=cg.CGEventCreateKeyboardEvent(None,0,dn)
   if not ev:raise RuntimeError("cg_event_create_failed")
   cg.CGEventKeyboardSetUnicodeString(ev,n,buf);post_ev(cg,cf,ev)
  time.sleep(0.01);i=j
def mac_scroll(mx,my,direction,amount):
 cg,cf=mac_cg();pt=CGP(float(mx),float(my))
 post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,5,pt,0));time.sleep(0.015)
 amt=int(amount)*3
 dy=amt if direction=="up" else (-amt if direction=="down" else 0)
 dx=amt if direction=="left" else (-amt if direction=="right" else 0)
 if hasattr(cg,"CGEventCreateScrollWheelEvent2"):
  ev=cg.CGEventCreateScrollWheelEvent2(None,1,2,dy,dx,0)
 else:
  ev=cg.CGEventCreateScrollWheelEvent(None,1,1,dy)
 post_ev(cg,cf,ev)
def run_step(env,k,disp,sw,sh,iw,ih,act):
 t=act["type"];mx=my=None
 if t=="wait":
  time.sleep(max(0.1,min(5.0,int(act.get("ms",1000))/1000.0)));return None,None,0.0
 if not k:out({"ok":False,"error":"no_desktop_display","hint":"No active desktop display found on this computer."})
 if t=="open_url":
  u=act["url"]
  if k=="macos":subprocess.Popen(["/usr/bin/open",u],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  else:
   br=next((b for b in ("google-chrome","chromium","chromium-browser","firefox","xdg-open") if shutil.which(b)),None)
   if not br:out({"ok":False,"error":"desktop_browser_missing","hint":"No browser launcher found on this computer."})
   subprocess.Popen([br,u],env=env,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,start_new_session=True)
  return None,None,1.2
 if k=="x11":
  if not shutil.which("xdotool"):out({"ok":False,"error":"desktop_input_unavailable","hint":"xdotool is not installed on this computer."})
  if t in ("click","double_click","triple_click","right_click","move"):
   mx,my=sc(act["x"],act["y"],iw,ih,sw,sh);cmd=["xdotool","mousemove","--sync",str(mx),str(my)]
   if t=="click":cmd+=["click","1"]
   elif t=="double_click":cmd+=["click","--repeat","2","--delay","75","1"]
   elif t=="triple_click":cmd+=["click","--repeat","3","--delay","70","1"]
   elif t=="right_click":cmd+=["click","3"]
   r=subprocess.run(cmd,env=env,capture_output=True,text=True,timeout=15)
   if r.returncode!=0:out({"ok":False,"error":"desktop_action_failed","hint":r.stderr.strip()[:220]})
   return mx,my,0.14
  if t=="drag":
   x1,y1=sc(act["fromX"],act["fromY"],iw,ih,sw,sh);mx,my=sc(act["toX"],act["toY"],iw,ih,sw,sh)
   cmd=["xdotool","mousemove","--sync",str(x1),str(y1),"mousedown","1"]
   for i in range(1,9):
    cmd+=["mousemove","--sync",str(round(x1+(mx-x1)*i/8)),str(round(y1+(my-y1)*i/8))]
   cmd+=["mouseup","1"]
   r=subprocess.run(cmd,env=env,capture_output=True,text=True,timeout=15)
   if r.returncode!=0:out({"ok":False,"error":"desktop_action_failed","hint":r.stderr.strip()[:220]})
   return mx,my,0.18
  if t=="type":
   lines=act["text"].split("\n")
   for li,seg in enumerate(lines):
    if seg:
     r=subprocess.run(["xdotool","type","--clearmodifiers","--delay","6","--",seg],env=env,capture_output=True,text=True,timeout=15)
     if r.returncode!=0:out({"ok":False,"error":"desktop_action_failed","hint":r.stderr.strip()[:220]})
    if li<len(lines)-1:
     r=subprocess.run(["xdotool","key","--clearmodifiers","Return"],env=env,capture_output=True,text=True,timeout=10)
     if r.returncode!=0:out({"ok":False,"error":"desktop_action_failed","hint":r.stderr.strip()[:220]})
   return None,None,0.22
  if t=="key":
   r=subprocess.run(["xdotool","key","--clearmodifiers","--",act["keys"]],env=env,capture_output=True,text=True,timeout=15)
   if r.returncode!=0:out({"ok":False,"error":"desktop_action_failed","hint":r.stderr.strip()[:220]})
   return None,None,0.14
  if t=="scroll":
   mx,my=sc(act["x"],act["y"],iw,ih,sw,sh);btn={"up":"4","down":"5","left":"6","right":"7"}[act["direction"]]
   r=subprocess.run(["xdotool","mousemove","--sync",str(mx),str(my),"click","--repeat",str(act.get("amount",3)),btn],env=env,capture_output=True,text=True,timeout=15)
   if r.returncode!=0:out({"ok":False,"error":"desktop_action_failed","hint":r.stderr.strip()[:220]})
   return mx,my,0.18
  out({"ok":False,"error":"unsupported_desktop_action"})
 if k=="wayland":
  if t=="type" and shutil.which("wtype"):
   r=subprocess.run(["wtype","--",act["text"]],env=env,capture_output=True,text=True,timeout=15)
   if r.returncode!=0:out({"ok":False,"error":"desktop_action_failed","hint":r.stderr.strip()[:220]})
   return None,None,0.2
  out({"ok":False,"error":"desktop_input_unavailable","hint":"Wayland desktop input requires xdotool/XWayland or wtype."})
 if k=="macos":
  if not mac_ax_trusted():
   out({"ok":False,"error":"desktop_input_unavailable","hint":"Enable Accessibility permission for Hivra in macOS System Settings -> Privacy & Security -> Accessibility."})
  if t in ("click","double_click","triple_click","right_click","move","drag","scroll") and (not sw or not sh):
   out({"ok":False,"error":"desktop_input_unavailable","hint":"macOS primary display is locked or unavailable."})
  if t in ("click","double_click","triple_click","right_click","move"):
   mx,my=sc(act["x"],act["y"],iw,ih,sw,sh)
   if shutil.which("cliclick"):
    op={"click":"c","double_click":"dc","triple_click":"tc","right_click":"rc","move":"m"}[t]
    r=subprocess.run(["cliclick",f"{op}:{mx},{my}"],capture_output=True,text=True,timeout=15)
    if r.returncode!=0:out({"ok":False,"error":"desktop_action_failed","hint":r.stderr.strip()[:220]})
   else:mac_mouse(t,mx,my)
   return mx,my,0.14
  if t=="drag":
   x1,y1=sc(act["fromX"],act["fromY"],iw,ih,sw,sh);mx,my=sc(act["toX"],act["toY"],iw,ih,sw,sh)
   mac_drag(x1,y1,mx,my);return mx,my,0.18
  if t=="type":
   mac_type(act["text"]);return None,None,0.22
  if t=="key":
   cm={"Return":36,"Escape":53,"Tab":48,"BackSpace":51,"Delete":117,"space":49,"Up":126,"Down":125,"Left":123,"Right":124,"Home":115,"End":119,"Page_Up":116,"Page_Down":121,"F1":122,"F2":120,"F3":99,"F4":118,"F5":96,"F6":97,"F7":98,"F8":100,"F9":101,"F10":109,"F11":103,"F12":111}
   ps=act["keys"].split("+");ky=ps[-1];ms=ps[:-1]
   mp={"ctrl":"control down","alt":"option down","shift":"shift down","super":"command down","meta":"command down"}
   us=(" using {"+", ".join(mp[m] for m in ms if m in mp)+"}") if ms else ""
   st=f"key code {cm[ky]}{us}" if ky in cm else f"keystroke (item 1 of argv){us}"
   r=subprocess.run(["/usr/bin/osascript","-e",f'on run argv\ntell application "System Events" to {st}\nend run',ky],capture_output=True,text=True,timeout=15)
   if r.returncode!=0:out({"ok":False,"error":"desktop_action_failed","hint":r.stderr.strip()[:220]})
   return None,None,0.14
  if t=="scroll":
   mx,my=sc(act["x"],act["y"],iw,ih,sw,sh);mac_scroll(mx,my,act["direction"],act.get("amount",3));return mx,my,0.18
  out({"ok":False,"error":"desktop_input_unavailable","hint":"Action not supported on macOS."})
 out({"ok":False,"error":"desktop_input_unavailable"})
try:
 req=json.loads(sys.argv[1]) if len(sys.argv)>1 else {}
 mode=req.get("mode") or ("act" if ("steps" in req or "action" in req) else "capture")
 mw=int(req.get("maxWidth",1280));mb=int(req.get("maxBytes",135000))
 if mode=="capture":
  out(capture(mw,mb,req.get("region")))
 steps=req.get("steps") or ([req["action"]] if "action" in req else [])
 if not steps:out({"ok":False,"error":"invalid_desktop_action"})
 env,k,disp=det(prefer_wayland=False)
 iw=int(req.get("imageWidth") or 0);ih=int(req.get("imageHeight") or 0)
 sw,sh=screen_size(env,k) if k else (0,0)
 last_mx=last_my=None;last_settle=0.0;last_type=steps[-1]["type"]
 for idx,step in enumerate(steps):
  mx,my,settle=run_step(env,k,disp,sw,sh,iw,ih,step)
  if mx is not None:last_mx,last_my=mx,my
  last_settle=settle
  if idx<len(steps)-1 and settle>0:time.sleep(settle)
 cap_after=bool(req.get("captureAfter",False))
 wait_after=req.get("waitAfterMs")
 if wait_after is not None:
  wa=max(0.0,min(3.0,int(wait_after)/1000.0))
  if wa>0:time.sleep(wa)
 elif cap_after:
  extra=last_settle if last_type=="open_url" else (0.0 if last_type=="wait" else 0.35)
  if extra>0:time.sleep(extra)
 elif last_type=="open_url":
  time.sleep(0.8)
 res={"ok":True,"action":last_type,"completedSteps":len(steps),"display":f"{k}:{disp}" if k else "none"}
 if last_mx is not None:res["mappedX"]=last_mx;res["mappedY"]=last_my
 if cap_after:
  shot=capture(mw,mb,None)
  if shot.get("ok"):
   shot.pop("ok",None);res["screenshot"]=shot
  else:res["captureWarning"]=shot.get("hint") or shot.get("error") or "capture_failed"
 out(res)
except Exception as ex:
 out({"ok":False,"error":"desktop_action_failed","hint":str(ex)[:220]})`;

export const CUA_CAPTURE_PY = CUA_PROGRAM_PY;
export const CUA_ACTION_PY = CUA_PROGRAM_PY;
