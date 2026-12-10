const CUA_CORE_PY = String.raw`import base64,ctypes as C,glob,hashlib,io,json,os,platform,shutil,struct,subprocess as S,sys,tempfile,time
P="HIVRA_CUA_JSON ";W=shutil.which;_DC={};_PIL=None
def out(d):print(P+json.dumps(d,separators=(",",":")),flush=True);sys.exit(0)
def fail(e,h=""):out({"ok":False,"error":e,"hint":h} if h else {"ok":False,"error":e})
def has_pil():
 global _PIL
 if _PIL is None:
  try:import PIL.Image;_PIL=True
  except Exception:_PIL=False
 return _PIL
def rtry(cmd,env=None,t=15,inp=None):
 try:
  r=S.run(cmd,env=env,input=inp,capture_output=True,text=True,timeout=t)
  return (True,"") if r.returncode==0 else (False,(r.stderr or "").strip()[:220])
 except Exception as ex:return False,str(ex)[:220]
def rok(cmd,env=None,t=15,inp=None):
 ok,err=rtry(cmd,env,t,inp)
 if not ok:fail("desktop_action_failed",err)
def rj(cmd,env=None,t=4):
 try:
  r=S.run(cmd,env=env,capture_output=True,text=True,timeout=t)
  return json.loads(r.stdout) if r.returncode==0 else None
 except Exception:return None
def newest(paths):
 try:return sorted(paths,key=os.path.getmtime,reverse=True)
 except OSError:return sorted(paths)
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
   if m in (0xc0,0xc1,0xc2,0xc3) and i+7<len(b):h,w=struct.unpack(">HH",b[i+3:i+7]);return w,h
   i+=ln
 return 0,0
def pil_jpg_mem(im,mw,mb):
 fh=hashlib.sha256(im.convert("L").resize((16,16)).tobytes()).hexdigest()[:16];raw=b""
 for w,q in ((mw,68),(min(mw,1024),52),(min(mw,800),40),(min(mw,640),32)):
  im2=im.copy()
  if im2.width>w:im2.thumbnail((w,max(1,int(im2.height*w/im2.width))))
  buf=io.BytesIO();im2.save(buf,"JPEG",quality=q,optimize=True);raw=buf.getvalue()
  if len(raw)<=mb:break
 return raw,fh
def sc(x,y,iw,ih,sw,sh):
 if iw and ih and sw and sh:return max(0,min(sw-1,round(x*sw/iw))),max(0,min(sh-1,round(y*sh/ih)))
 return (max(0,min(sw-1,int(x))),max(0,min(sh-1,int(y)))) if (sw and sh) else (int(x),int(y))
def map_region(reg,sw,sh):
 if not reg or not sw or not sh:return None
 riw,rih=int(reg.get("imageWidth") or 0),int(reg.get("imageHeight") or 0);mw_,mh_=min(64,sw),min(64,sh)
 rx0=round(reg["x"]*sw/riw) if (riw and rih) else int(reg["x"]);ry0=round(reg["y"]*sh/rih) if (riw and rih) else int(reg["y"])
 rx1=round((reg["x"]+reg["width"])*sw/riw) if (riw and rih) else int(reg["x"]+reg["width"]);ry1=round((reg["y"]+reg["height"])*sh/rih) if (riw and rih) else int(reg["y"]+reg["height"])
 x0,y0=max(0,min(sw-mw_,rx0)),max(0,min(sh-mh_,ry0))
 return (x0,y0,max(x0+mw_,min(sw,rx1))-x0,max(y0+mh_,min(sh,ry1))-y0)`;

const CUA_LINUX_PY = String.raw`_XGEO={}
def x_ok(env):
 if W("xdotool"):
  try:
   r=S.run(["xdotool","getdisplaygeometry"],env=env,capture_output=True,text=True,timeout=3)
   if r.returncode==0:
    ps=r.stdout.strip().split()
    if len(ps)==2 and ps[0].isdigit() and ps[1].isdigit():_XGEO[env.get("DISPLAY","")]=(int(ps[0]),int(ps[1]))
    return True
  except Exception:pass
 if W("xdpyinfo"):
  try:
   if S.run(["xdpyinfo"],env=env,capture_output=True,timeout=3).returncode==0:return True
  except Exception:pass
 return not W("xdotool") and not W("xdpyinfo")
def det_wayland(e,u):
 for rd in (e.get("XDG_RUNTIME_DIR",""),f"/run/user/{u}","/tmp/runtime-ubuntu"):
  if not rd or not os.path.isdir(rd):continue
  try:
   if os.stat(rd).st_uid!=u:continue
  except OSError:continue
  wd=e.get("WAYLAND_DISPLAY","")
  if not (wd and os.path.exists(os.path.join(rd,wd))):
   wd=next((os.path.basename(s) for s in sorted(glob.glob(os.path.join(rd,"wayland-*"))) if not s.endswith(".lock")),"")
  if not wd:continue
  we=e.copy();we["XDG_RUNTIME_DIR"]=rd;we["WAYLAND_DISPLAY"]=wd
  if not we.get("HYPRLAND_INSTANCE_SIGNATURE"):
   hs=[os.path.basename(os.path.dirname(p)) for p in newest(glob.glob(os.path.join(rd,"hypr","*",".socket.sock")))]
   if hs:we["HYPRLAND_INSTANCE_SIGNATURE"]=hs[0]
  if not we.get("SWAYSOCK"):
   ss=newest(glob.glob(os.path.join(rd,"sway-ipc.*.sock")))
   if ss:we["SWAYSOCK"]=ss[0]
  if not we.get("YDOTOOL_SOCKET"):
   for ys in (os.path.join(rd,".ydotool_socket"),"/tmp/.ydotool_socket","/run/ydotoold/socket"):
    if os.path.exists(ys):we["YDOTOOL_SOCKET"]=ys;break
  return we,wd
 return None,None
def det_x11(e,u):
 xs=[e["DISPLAY"]] if e.get("DISPLAY") else []
 for p in ("X0","X1","X99"):
  if os.path.exists("/tmp/.X11-unix/"+p) and ":"+p[1:] not in xs:xs.append(":"+p[1:])
 for p in sorted(glob.glob("/tmp/.X11-unix/X*")):
  d=":"+os.path.basename(p)[1:]
  if d not in xs:xs.append(d)
 xa=""
 if not e.get("XAUTHORITY"):
  for c in [os.path.expanduser("~/.Xauthority"),f"/run/user/{u}/gdm/Xauthority"]+glob.glob(f"/run/user/{u}/xauth_*")+glob.glob(f"/run/user/{u}/.mutter-Xwaylandauth*"):
   if os.path.exists(c):xa=c;break
 for d in xs:
  te=e.copy();te["DISPLAY"]=d
  if xa:te["XAUTHORITY"]=xa
  if x_ok(te):return te,d
 return None,None
def x11_screen_size(env):
 dk=env.get("DISPLAY","")
 if dk in _XGEO:return _XGEO[dk]
 if W("xdotool"):
  try:
   g=S.run(["xdotool","getdisplaygeometry"],env=env,capture_output=True,text=True,timeout=4);ps=g.stdout.strip().split()
   if g.returncode==0 and len(ps)==2 and ps[0].isdigit() and ps[1].isdigit():
    _XGEO[dk]=(int(ps[0]),int(ps[1]));return _XGEO[dk]
  except Exception:pass
 return 0,0
def x11_geo_and_win(env):
 sw,sh=_XGEO.get(env.get("DISPLAY",""),(0,0));win=""
 if W("xdotool"):
  try:
   cmd=["xdotool"]+([] if sw else ["getdisplaygeometry"])+["getactivewindow","getwindowname"]
   r=S.run(cmd,env=env,capture_output=True,text=True,timeout=4)
   ls=[ln.strip() for ln in r.stdout.splitlines() if ln.strip()]
   if not sw and ls:
    ps=ls[0].split()
    if len(ps)==2 and ps[0].isdigit() and ps[1].isdigit():sw,sh=int(ps[0]),int(ps[1]);_XGEO[env.get("DISPLAY","")]=(sw,sh);ls=ls[1:]
   if ls:win=ls[-1][:120]
  except Exception:pass
 return (sw,sh),win
def wl_screen_size(env):
 if W("hyprctl") and env.get("HYPRLAND_INSTANCE_SIGNATURE"):
  ms=rj(["hyprctl","-j","monitors"],env)
  if isinstance(ms,list) and ms:
   m=next((x for x in ms if x.get("focused")),ms[0]);sv=float(m.get("scale") or 1.0) or 1.0
   w,h=round(float(m.get("width") or 0)/sv),round(float(m.get("height") or 0)/sv)
   if int(m.get("transform") or 0) in (1,3,5,7):w,h=h,w
   if w>0 and h>0:return int(w),int(h)
 if W("swaymsg") and env.get("SWAYSOCK"):
  os_=rj(["swaymsg","-t","get_outputs"],env)
  if isinstance(os_,list):
   m=next((x for x in os_ if x.get("focused")),next((x for x in os_ if x.get("active")),None))
   if m and isinstance(m.get("rect"),dict):
    w,h=int(m["rect"].get("width") or 0),int(m["rect"].get("height") or 0)
    if w>0 and h>0:return w,h
 if W("wlr-randr"):
  os_=rj(["wlr-randr","--json"],env)
  if isinstance(os_,list) and os_:
   m=next((x for x in os_ if x.get("enabled")),os_[0]);cm=next((md for md in (m.get("modes") or []) if md.get("current")),None)
   if cm:sv=float(m.get("scale") or 1.0) or 1.0;return round(cm["width"]/sv),round(cm["height"]/sv)
 return x11_screen_size(env) if env.get("DISPLAY") else (0,0)
def wl_front_app(env):
 if W("hyprctl") and env.get("HYPRLAND_INSTANCE_SIGNATURE"):
  d=rj(["hyprctl","-j","activewindow"],env,3)
  if isinstance(d,dict) and (d.get("title") or d.get("class")):return (d.get("title") or d.get("class")).strip()[:120]
 if W("swaymsg") and env.get("SWAYSOCK"):
  tr=rj(["swaymsg","-t","get_tree"],env,3);st=[tr] if isinstance(tr,dict) else []
  while st:
   n=st.pop()
   if n.get("focused") and (n.get("name") or n.get("app_id")):return (n.get("name") or n.get("app_id")).strip()[:120]
   st.extend((n.get("nodes") or [])+(n.get("floating_nodes") or []))
 if W("xdotool") and env.get("DISPLAY"):
  try:
   aw=S.run(["xdotool","getactivewindow","getwindowname"],env=env,capture_output=True,text=True,timeout=3)
   if aw.returncode==0 and aw.stdout.strip():return aw.stdout.strip()[:120]
  except Exception:pass
 return ""
YKC={"ctrl":29,"alt":56,"shift":42,"super":125,"meta":125,"Return":28,"Escape":1,"Tab":15,"BackSpace":14,"Delete":111,"space":57,"Up":103,"Down":108,"Left":105,"Right":106,"Home":102,"End":107,"Page_Up":104,"Page_Down":109,"F11":87,"F12":88}
for _i,_r in enumerate(("1234567890","qwertyuiop","asdfghjkl","zxcvbnm")):
 for _j,_c in enumerate(_r):YKC[_c]=(2,16,30,44)[_i]+_j
for _i in range(1,11):YKC[f"F{_i}"]=58+_i
def ydo_move(env,mx,my):
 if env.get("HYPRLAND_INSTANCE_SIGNATURE") and W("hyprctl"):
  ok,_=rtry(["hyprctl","dispatch","movecursor",str(mx),str(my)],env,8)
  if ok:return True,""
 ok,err=rtry(["ydotool","mousemove","--absolute","-x",str(mx),"-y",str(my)],env,10)
 return (True,"") if ok else rtry(["ydotool","mousemove","-a","-x",str(mx),"-y",str(my)],env,10)
def run_x11(env,sw,sh,iw,ih,act):
 t=act["type"]
 if not W("xdotool"):fail("desktop_input_unavailable","xdotool is not installed on this computer (install xdotool).")
 if t in ("click","double_click","triple_click","right_click","move"):
  mx,my=sc(act["x"],act["y"],iw,ih,sw,sh)
  rok(["xdotool","mousemove","--sync",str(mx),str(my)]+{"click":["click","1"],"double_click":["click","--repeat","2","--delay","60","1"],"triple_click":["click","--repeat","3","--delay","55","1"],"right_click":["click","3"],"move":[]}[t],env);return mx,my,0.06
 if t=="drag":
  x1,y1=sc(act["fromX"],act["fromY"],iw,ih,sw,sh);mx,my=sc(act["toX"],act["toY"],iw,ih,sw,sh)
  cmd=["xdotool","mousemove","--sync",str(x1),str(y1),"mousedown","1"]+[a for i in range(1,9) for a in ("mousemove","--sync",str(round(x1+(mx-x1)*i/8)),str(round(y1+(my-y1)*i/8)))]+["mouseup","1"]
  rok(cmd,env);return mx,my,0.10
 if t=="type":
  lines=act["text"].split("\n")
  for li,ln in enumerate(lines):
   parts=ln.split("\t")
   for pi,seg in enumerate(parts):
    if seg:rok(["xdotool","type","--clearmodifiers","--delay","4","--",seg],env)
    if pi<len(parts)-1:rok(["xdotool","key","--clearmodifiers","Tab"],env,10)
   if li<len(lines)-1:rok(["xdotool","key","--clearmodifiers","Return"],env,10)
  return None,None,0.08
 if t=="key":rok(["xdotool","key","--clearmodifiers","--","+".join("Super_L" if p in ("super","meta") else p for p in act["keys"].split("+"))],env);return None,None,0.06
 if t=="scroll":mx,my=sc(act["x"],act["y"],iw,ih,sw,sh);rok(["xdotool","mousemove","--sync",str(mx),str(my),"click","--repeat",str(act.get("amount",3)),{"up":"4","down":"5","left":"6","right":"7"}[act["direction"]]],env);return mx,my,0.08
 fail("unsupported_desktop_action")
def run_wl(env,sw,sh,iw,ih,act):
 t=act["type"];hy,hd,hw=bool(W("ydotool")),bool(W("dotool")),bool(W("wtype"));last_err=""
 if t in ("click","double_click","triple_click","right_click","move"):
  mx,my=sc(act["x"],act["y"],iw,ih,sw,sh)
  if hy:
   ok,err=ydo_move(env,mx,my)
   if ok:
    if t=="move":return mx,my,0.06
    time.sleep(0.01);rep=3 if t=="triple_click" else (2 if t=="double_click" else 1)
    ok,err=rtry(["ydotool","click"]+(["--repeat",str(rep),"--next-delay","55"] if rep>1 else [])+["0xC1" if t=="right_click" else "0xC0"],env)
    if ok:return mx,my,0.06
   last_err=err or last_err
  if hd and sw>0 and sh>0:
   cmds=[f"mouseto {mx/sw:.4f} {my/sh:.4f}"]+(["click right"] if t=="right_click" else ["click left"]*(3 if t=="triple_click" else (2 if t=="double_click" else (1 if t=="click" else 0))))
   ok,err=rtry(["dotool"],env,inp="\n".join(cmds)+"\n")
   if ok:return mx,my,0.06
   last_err=err or last_err
  if t=="move" and env.get("HYPRLAND_INSTANCE_SIGNATURE") and W("hyprctl"):
   ok,err=rtry(["hyprctl","dispatch","movecursor",str(mx),str(my)],env,8)
   if ok:return mx,my,0.06
   last_err=err or last_err
 if t=="drag":
  x1,y1=sc(act["fromX"],act["fromY"],iw,ih,sw,sh);mx,my=sc(act["toX"],act["toY"],iw,ih,sw,sh)
  if hy:
   ok,err=ydo_move(env,x1,y1)
   if ok:
    time.sleep(0.012);ok,err=rtry(["ydotool","click","0x40"],env,10)
    if ok:
     for i in range(1,9):ydo_move(env,round(x1+(mx-x1)*i/8),round(y1+(my-y1)*i/8));time.sleep(0.01)
     ok,err=rtry(["ydotool","click","0x80"],env,10)
     if ok:return mx,my,0.10
   last_err=err or last_err
  if hd and sw>0 and sh>0:
   cmds=[f"mouseto {x1/sw:.4f} {y1/sh:.4f}","buttondown left"]+[f"mouseto {round(x1+(mx-x1)*i/8)/sw:.4f} {round(y1+(my-y1)*i/8)/sh:.4f}" for i in range(1,9)]+["buttonup left"]
   ok,err=rtry(["dotool"],env,inp="\n".join(cmds)+"\n")
   if ok:return mx,my,0.10
   last_err=err or last_err
 if t=="scroll":
  mx,my=sc(act["x"],act["y"],iw,ih,sw,sh);amt=int(act.get("amount",3));dr=act["direction"]
  if hy:
   ok,err=ydo_move(env,mx,my)
   if ok:
    time.sleep(0.01);dy=amt if dr=="up" else (-amt if dr=="down" else 0);dx=amt if dr=="right" else (-amt if dr=="left" else 0)
    ok,err=rtry(["ydotool","mousemove","-w","--",str(dx),str(dy)],env)
    if ok:return mx,my,0.08
   last_err=err or last_err
  if hd and sw>0 and sh>0:
   ok,err=rtry(["dotool"],env,inp=f"mouseto {mx/sw:.4f} {my/sh:.4f}\n"+(f"wheel {amt if dr=='up' else -amt}" if dr in ("up","down") else f"hwheel {amt if dr=='right' else -amt}")+"\n")
   if ok:return mx,my,0.08
   last_err=err or last_err
 if t=="type":
  lines=act["text"].split("\n")
  if hw:
   ok=True;err=""
   for li,ln in enumerate(lines):
    parts=ln.split("\t")
    for pi,seg in enumerate(parts):
     if seg and ok:ok,err=rtry(["wtype","--",seg],env)
     if pi<len(parts)-1 and ok:ok,err=rtry(["wtype","-k","Tab"],env,10)
    if li<len(lines)-1 and ok:ok,err=rtry(["wtype","-k","Return"],env,10)
   if ok:return None,None,0.08
   last_err=err or last_err
  if hy:
   ok=True;err=""
   for li,ln in enumerate(lines):
    parts=ln.split("\t")
    for pi,seg in enumerate(parts):
     if seg and ok:ok,err=rtry(["ydotool","type","--key-delay","4","--",seg],env)
     if pi<len(parts)-1 and ok:ok,err=rtry(["ydotool","key","15:1","15:0"],env,10)
    if li<len(lines)-1 and ok:ok,err=rtry(["ydotool","key","28:1","28:0"],env,10)
   if ok:return None,None,0.08
   last_err=err or last_err
  if hd:
   cmds=[]
   for li,ln in enumerate(lines):
    parts=ln.split("\t")
    for pi,seg in enumerate(parts):
     if seg:cmds.append("type "+seg)
     if pi<len(parts)-1:cmds.append("key tab")
    if li<len(lines)-1:cmds.append("key enter")
   ok,err=rtry(["dotool"],env,inp="\n".join(cmds)+"\n")
   if ok:return None,None,0.08
   last_err=err or last_err
 if t=="key":
  ps=act["keys"].split("+");mods,ky=ps[:-1],ps[-1]
  if hw:
   wm={"ctrl":"ctrl","alt":"alt","shift":"shift","super":"logo","meta":"logo"};wk={"Page_Up":"Prior","Page_Down":"Next"}
   ok,err=rtry(["wtype"]+[x for m in mods for x in ("-M",wm.get(m,m))]+["-k",wk.get(ky,ky)]+[x for m in reversed(mods) for x in ("-m",wm.get(m,m))],env)
   if ok:return None,None,0.06
   last_err=err or last_err
  if hy:
   kcs=[YKC.get(p) or YKC.get(p.lower()) for p in ps]
   if all(kcs):
    ok,err=rtry(["ydotool","key"]+[f"{c}:1" for c in kcs]+[f"{c}:0" for c in reversed(kcs)],env)
    if ok:return None,None,0.06
    last_err=err or last_err
  if hd:
   dm={"Return":"enter","Escape":"esc","BackSpace":"backspace","Delete":"delete","Page_Up":"pageup","Page_Down":"pagedown"}
   ok,err=rtry(["dotool"],env,inp="key "+"+".join(dm.get(p,p.lower()) for p in ps)+"\n")
   if ok:return None,None,0.06
   last_err=err or last_err
 xe,_=det_x11(env,os.getuid())
 if xe and W("xdotool"):
  xsw,xsh=(sw,sh) if (sw and sh) else x11_screen_size(xe)
  return run_x11(xe,xsw,xsh,iw,ih,act)
 if last_err and ("socket" in last_err.lower() or "ydotoold" in last_err.lower()):
  fail("desktop_input_unavailable","ydotoold daemon is not running. Start it with: systemctl --user enable --now ydotool (or install dotool/wtype).")
 fail("desktop_input_unavailable",last_err or "Wayland desktop input requires ydotool (or dotool) and wtype (install ydotool wtype).")
def linux_capture(env,k,disp,mw,mb,reg,tmp,rtmp,tmp2):
 if k=="wayland":sw,sh=wl_screen_size(env);win=wl_front_app(env)
 else:(sw,sh),win=x11_geo_and_win(env)
 crop=map_region(reg,sw,sh);pre=False;piped=False;cmd=None;pil_ok=has_pil()
 if k=="wayland":
  if W("grim"):
   if pil_ok:cmd=["grim"]+(["-g",f"{crop[0]},{crop[1]} {crop[2]}x{crop[3]}"] if crop else [])+["-t","ppm","-"];piped=True
   else:cmd=["grim"]+(["-g",f"{crop[0]},{crop[1]} {crop[2]}x{crop[3]}"] if crop else [])+["-t","jpeg","-q","68","-"];piped=True
   pre=bool(crop)
  elif W("spectacle"):cmd=["spectacle","-b","-n","-o",rtmp]
  elif W("gnome-screenshot"):cmd=["gnome-screenshot","-f",rtmp]
  else:
   xe,xd=det_x11(env,os.getuid())
   if xe:env,k,disp=xe,"x11",xd;(sw,sh),win=x11_geo_and_win(xe);crop=map_region(reg,sw,sh)
 if cmd is None and k=="x11":
  if W("maim"):
   if pil_ok:cmd=["maim","-f","bmp"]+(["-g",f"{crop[2]}x{crop[3]}+{crop[0]}+{crop[1]}"] if crop else []);piped=True
   else:cmd=["maim","-f","jpg","-m","7"]+(["-g",f"{crop[2]}x{crop[3]}+{crop[0]}+{crop[1]}"] if crop else []);piped=True
   pre=bool(crop)
  elif W("import"):
   if pil_ok:cmd=["import","-window","root","bmp:-"];piped=True
   else:cmd=["import","-window","root","-quality","68","jpeg:-"];piped=True
  elif W("scrot"):cmd=["scrot",rtmp]
  elif W("ffmpeg"):cmd=["ffmpeg","-y","-f","x11grab","-i",disp,"-frames:v","1",rtmp]
 if cmd is None:return {"ok":False,"error":"capture_tool_missing","hint":"Install grim (Wayland) or maim/import/scrot/ffmpeg (X11) to capture desktop screens."}
 r=S.run(cmd,env=env,capture_output=True,timeout=15)
 if r.returncode!=0:return {"ok":False,"error":"capture_failed","hint":r.stderr.decode("utf8","ignore")[:220]}
 if piped:
  raw=r.stdout
  if not raw:return {"ok":False,"error":"capture_failed","hint":"Capture command exited without image output."}
  src=None
 else:
  src=tmp if os.path.exists(tmp) else rtmp
  if not os.path.exists(src):return {"ok":False,"error":"capture_failed","hint":"Capture command exited without writing an image."}
  raw=open(src,"rb").read()
 if not sw:
  dw,dh=dims(raw)
  if dw:sw,sh=dw,dh
 if not crop and reg:crop=map_region(reg,sw,sh)
 ec=None if pre else crop;conv=False
 if pil_ok:
  try:
   from PIL import Image
   im=Image.open(io.BytesIO(raw) if src is None else src).convert("RGB")
   if not sw:sw,sh=im.size
   if not crop and reg:crop=map_region(reg,sw,sh);ec=None if pre else crop
   if ec:
    sx,sy=(im.width/sw if sw else 1.0),(im.height/sh if sh else 1.0)
    x0,y0=max(0,min(im.width-1,int(ec[0]*sx))),max(0,min(im.height-1,int(ec[1]*sy)))
    im=im.crop((x0,y0,max(x0+1,min(im.width,int((ec[0]+ec[2])*sx))),max(y0+1,min(im.height,int((ec[1]+ec[3])*sy)))))
   raw,fhash=pil_jpg_mem(im,mw,mb);conv=True
  except Exception:pil_ok=False
 if not conv:
  iw0,ih0=dims(raw);is_jpg=raw[:2]==b"\xff\xd8"
  if not (is_jpg and not ec and len(raw)<=mb and (not iw0 or iw0<=mw)):
   if src is None:src=tmp if is_jpg else rtmp;open(src,"wb").write(raw)
   if W("convert"):
    for w,q in ((mw,68),(min(mw,1024),52),(min(mw,800),40),(min(mw,640),32)):
     S.run(["convert",src]+(["-crop",f"{ec[2]}x{ec[3]}+{ec[0]}+{ec[1]}","+repage"] if ec else [])+["-resize",f"{w}x>","-quality",str(q),tmp2],capture_output=True,timeout=10)
     if os.path.exists(tmp2):
      raw=open(tmp2,"rb").read();conv=True
      if len(raw)<=mb:break
   elif W("ffmpeg"):
    for w,q in ((mw,"6"),(min(mw,800),"10"),(min(mw,640),"14")):
     S.run(["ffmpeg","-y","-i",src,"-vf",(f"crop={ec[2]}:{ec[3]}:{ec[0]}:{ec[1]}," if ec else "")+f"scale=min(iw\\,{w}):-2","-q:v",q,tmp2],capture_output=True,timeout=10)
     if os.path.exists(tmp2):
      raw=open(tmp2,"rb").read();conv=True
      if len(raw)<=mb:break
  fhash=hashlib.sha256(raw).hexdigest()[:16]
 return {"ok":True,"raw":raw,"sw":sw,"sh":sh,"win":win,"mime":"image/jpeg" if (conv or raw[:2]==b"\xff\xd8") else "image/png","crop":crop,"fhash":fhash,"k":k,"disp":disp}`;

const CUA_MAC_WIN_PY = String.raw`class CGP(C.Structure):_fields_=[("x",C.c_double),("y",C.c_double)]
_cg=None
def mac_cg():
 global _cg
 if _cg:return _cg
 cg=C.CDLL("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics")
 cf=C.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
 vp,u32,i32=C.c_void_p,C.c_uint32,C.c_int32
 cg.CGMainDisplayID.restype=u32;cg.CGDisplayPixelsWide.argtypes=cg.CGDisplayPixelsHigh.argtypes=[u32]
 cg.CGDisplayPixelsWide.restype=cg.CGDisplayPixelsHigh.restype=C.c_size_t
 cg.CGEventCreateMouseEvent.argtypes=[vp,u32,CGP,u32];cg.CGEventCreateMouseEvent.restype=vp
 cg.CGEventCreateKeyboardEvent.argtypes=[vp,C.c_uint16,C.c_bool];cg.CGEventCreateKeyboardEvent.restype=vp
 cg.CGEventKeyboardSetUnicodeString.argtypes=[vp,C.c_ulong,vp];cg.CGEventSetIntegerValueField.argtypes=[vp,u32,C.c_int64];cg.CGEventPost.argtypes=[u32,vp]
 if hasattr(cg,"CGEventCreateScrollWheelEvent2"):cg.CGEventCreateScrollWheelEvent2.argtypes=[vp,u32,u32,i32,i32,i32];cg.CGEventCreateScrollWheelEvent2.restype=vp
 cg.CGEventCreateScrollWheelEvent.argtypes=[vp,u32,u32,i32];cg.CGEventCreateScrollWheelEvent.restype=vp
 if hasattr(cg,"CGPreflightScreenCaptureAccess"):cg.CGPreflightScreenCaptureAccess.restype=C.c_bool
 cf.CFRelease.argtypes=[vp];_cg=(cg,cf);return _cg
def post_ev(cg,cf,ev):
 if not ev:raise RuntimeError("cg_event_create_failed")
 try:cg.CGEventPost(0,ev)
 finally:cf.CFRelease(ev)
def mac_ax_trusted():
 try:a=C.CDLL("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices");a.AXIsProcessTrusted.restype=C.c_bool;return bool(a.AXIsProcessTrusted())
 except Exception:return True
def mac_screen_allowed():
 try:
  cg,_=mac_cg()
  if hasattr(cg,"CGPreflightScreenCaptureAccess"):return bool(cg.CGPreflightScreenCaptureAccess())
 except Exception:pass
 return True
def mac_logical():
 try:
  cg,_=mac_cg();d=cg.CGMainDisplayID();w,h=int(cg.CGDisplayPixelsWide(d)),int(cg.CGDisplayPixelsHigh(d))
  if w>0 and h>0:return w,h
 except Exception:pass
 try:
  r=S.run(["/usr/bin/osascript","-l","JavaScript","-e","ObjC.import('AppKit');var sc=$.NSScreen.screens;if(sc&&sc.count>0){var f=sc.objectAtIndex(0).frame;f.size.width+' '+f.size.height}"],capture_output=True,text=True,timeout=5)
  ps=r.stdout.strip().split()
  if r.returncode==0 and len(ps)==2:return int(float(ps[0])),int(float(ps[1]))
 except Exception:pass
 return 0,0
def mac_front_app():
 try:
  r=S.run(["/usr/bin/osascript","-l","JavaScript","-e","ObjC.import('AppKit');var a=$.NSWorkspace.sharedWorkspace.frontmostApplication;a?a.localizedName.js:''"],capture_output=True,text=True,timeout=3)
  if r.returncode==0:return r.stdout.strip()[:120]
 except Exception:pass
 return ""
def mac_mouse(t,mx,my):
 cg,cf=mac_cg();pt=CGP(float(mx),float(my));post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,5,pt,0))
 if t=="move":return
 time.sleep(0.012)
 if t=="right_click":
  for et in (3,4):post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,et,pt,1));time.sleep(0.016)
  return
 cnt=3 if t=="triple_click" else (2 if t=="double_click" else 1)
 for c in range(1,cnt+1):
  for et,sl in ((1,0.02),(2,0)):
   ev=cg.CGEventCreateMouseEvent(None,et,pt,0);cg.CGEventSetIntegerValueField(ev,1,c);post_ev(cg,cf,ev)
   if sl:time.sleep(sl)
  if c<cnt:time.sleep(0.04)
def mac_drag(x1,y1,x2,y2):
 cg,cf=mac_cg();p1,p2=CGP(float(x1),float(y1)),CGP(float(x2),float(y2))
 post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,5,p1,0));time.sleep(0.012);post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,1,p1,0));time.sleep(0.02)
 for i in range(1,9):post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,6,CGP(float(x1+(x2-x1)*i/8),float(y1+(y2-y1)*i/8)),0));time.sleep(0.01)
 post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,2,p2,0))
def mac_type(text):
 cg,cf=mac_cg();i=0
 while i<len(text):
  ch=text[i]
  if ch in ("\n","\t"):
   for dn in (True,False):post_ev(cg,cf,cg.CGEventCreateKeyboardEvent(None,36 if ch=="\n" else 48,dn))
   time.sleep(0.01);i+=1;continue
  j=i;u=0
  while j<len(text) and text[j] not in ("\n","\t"):
   cu=2 if ord(text[j])>0xFFFF else 1
   if u+cu>16 and j>i:break
   u+=cu;j+=1
  seg=text[i:j].encode("utf-16-le");n=len(seg)//2;buf=(C.c_ubyte*len(seg)).from_buffer_copy(seg)
  for dn in (True,False):ev=cg.CGEventCreateKeyboardEvent(None,0,dn);cg.CGEventKeyboardSetUnicodeString(ev,n,buf);post_ev(cg,cf,ev)
  time.sleep(0.008);i=j
def mac_scroll(mx,my,dr,amt):
 cg,cf=mac_cg();post_ev(cg,cf,cg.CGEventCreateMouseEvent(None,5,CGP(float(mx),float(my)),0));time.sleep(0.012)
 a=int(amt)*3;dy=a if dr=="up" else (-a if dr=="down" else 0);dx=a if dr=="left" else (-a if dr=="right" else 0)
 post_ev(cg,cf,cg.CGEventCreateScrollWheelEvent2(None,1,2,dy,dx,0) if hasattr(cg,"CGEventCreateScrollWheelEvent2") else cg.CGEventCreateScrollWheelEvent(None,1,1,dy))
class _WMI(C.Structure):_fields_=[("dx",C.c_long),("dy",C.c_long),("mouseData",C.c_ulong),("dwFlags",C.c_ulong),("time",C.c_ulong),("dwExtraInfo",C.c_size_t)]
class _WKI(C.Structure):_fields_=[("wVk",C.c_ushort),("wScan",C.c_ushort),("dwFlags",C.c_ulong),("time",C.c_ulong),("dwExtraInfo",C.c_size_t)]
class _WHI(C.Structure):_fields_=[("uMsg",C.c_ulong),("wParamL",C.c_ushort),("wParamH",C.c_ushort)]
class _WIU(C.Union):_fields_=[("mi",_WMI),("ki",_WKI),("hi",_WHI)]
class _WIN(C.Structure):_fields_=[("type",C.c_ulong),("u",_WIU)]
class _GSI(C.Structure):_fields_=[("v",C.c_uint32),("cb",C.c_void_p),("nb",C.c_int),("nc",C.c_int)]
class _GGU(C.Structure):_fields_=[("d1",C.c_uint32),("d2",C.c_uint16),("d3",C.c_uint16),("d4",C.c_ubyte*8)]
class _GEP(C.Structure):_fields_=[("g",_GGU),("n",C.c_ulong),("t",C.c_ulong),("v",C.c_void_p)]
class _GEPS(C.Structure):_fields_=[("c",C.c_uint),("p",_GEP*1)]
class _BIH(C.Structure):_fields_=[("sz",C.c_uint32),("w",C.c_long),("h",C.c_long),("pl",C.c_uint16),("bc",C.c_uint16),("cp",C.c_uint32),("is_",C.c_uint32),("xp",C.c_long),("yp",C.c_long),("cu",C.c_uint32),("ci",C.c_uint32)]
_wu=None;_wdpi=False
def win_u32():
 global _wu,_wdpi
 if _wu is None:
  u=C.WinDLL("user32",use_last_error=True);vp=C.c_void_p
  u.SendInput.argtypes=[C.c_uint,C.POINTER(_WIN),C.c_int];u.SendInput.restype=C.c_uint
  u.SetCursorPos.argtypes=[C.c_int,C.c_int];u.GetSystemMetrics.argtypes=[C.c_int];u.GetForegroundWindow.restype=vp
  u.GetWindowTextLengthW.argtypes=[vp];u.GetWindowTextW.argtypes=[vp,C.c_wchar_p,C.c_int]
  u.GetDC.argtypes=[vp];u.GetDC.restype=vp;u.ReleaseDC.argtypes=[vp,vp];_wu=u
 if not _wdpi:
  _wdpi=True
  try:_wu.SetProcessDpiAwarenessContext.argtypes=[C.c_void_p];_wu.SetProcessDpiAwarenessContext(C.c_void_p(-4))
  except Exception:
   try:_wu.SetProcessDPIAware()
   except Exception:pass
 return _wu
def win_screen_size():
 try:u=win_u32();w,h=int(u.GetSystemMetrics(0)),int(u.GetSystemMetrics(1));return (w,h) if w>0 and h>0 else (0,0)
 except Exception:return 0,0
def win_front_app():
 try:
  u=win_u32();hw=u.GetForegroundWindow();ln=u.GetWindowTextLengthW(hw) if hw else 0
  if ln<=0:return ""
  b=C.create_unicode_buffer(ln+1);u.GetWindowTextW(hw,b,ln+1);return b.value.strip()[:120]
 except Exception:return ""
def win_send(items):
 if not items:return
 if win_u32().SendInput(len(items),(_WIN*len(items))(*items),C.sizeof(_WIN))==0:
  fail("desktop_input_unavailable","Windows blocked input to this window (it may be an elevated Administrator/UAC prompt or the screen is locked).")
def _wmi(fl,dx=0,dy=0,dt=0):return _WIN(type=0,u=_WIU(mi=_WMI(dx=dx,dy=dy,mouseData=dt&0xFFFFFFFF,dwFlags=fl)))
def _wki(vk=0,sc_=0,fl=0):return _WIN(type=1,u=_WIU(ki=_WKI(wVk=vk,wScan=sc_,dwFlags=fl)))
def _wmv(mx,my,sw,sh):
 win_u32().SetCursorPos(int(mx),int(my))
 win_send([_wmi(0x8001,round(int(mx)*65535/max(1,sw-1)) if sw>1 else 0,round(int(my)*65535/max(1,sh-1)) if sh>1 else 0)])
def win_mouse(t,mx,my,sw,sh):
 _wmv(mx,my,sw,sh)
 if t=="move":return
 time.sleep(0.01)
 if t=="right_click":win_send([_wmi(8)]);time.sleep(0.015);win_send([_wmi(16)]);return
 cnt=3 if t=="triple_click" else (2 if t=="double_click" else 1)
 for c in range(cnt):
  win_send([_wmi(2)]);time.sleep(0.02);win_send([_wmi(4)])
  if c<cnt-1:time.sleep(0.04)
def win_drag(x1,y1,x2,y2,sw,sh):
 _wmv(x1,y1,sw,sh);time.sleep(0.012);win_send([_wmi(2)]);time.sleep(0.02)
 for i in range(1,9):_wmv(round(x1+(x2-x1)*i/8),round(y1+(y2-y1)*i/8),sw,sh);time.sleep(0.01)
 win_send([_wmi(4)])
def win_scroll(mx,my,dr,amt,sw,sh):
 _wmv(mx,my,sw,sh);time.sleep(0.01);d=int(amt)*120
 win_send([_wmi(0x800,dt=d if dr=="up" else -d)] if dr in ("up","down") else [_wmi(0x1000,dt=d if dr=="right" else -d)])
def win_type(text):
 i=0
 while i<len(text):
  ch=text[i]
  if ch in ("\n","\t"):vk=13 if ch=="\n" else 9;win_send([_wki(vk),_wki(vk,fl=2)]);time.sleep(0.006);i+=1;continue
  j=i
  while j<len(text) and text[j] not in ("\n","\t") and j-i<64:j+=1
  raw=text[i:j].encode("utf-16-le");ev=[]
  for k in range(0,len(raw),2):u16=raw[k]|(raw[k+1]<<8);ev+=[_wki(sc_=u16,fl=4),_wki(sc_=u16,fl=6)]
  win_send(ev);time.sleep(0.004);i=j
WVK={"ctrl":(17,0),"alt":(18,0),"shift":(16,0),"super":(91,1),"meta":(91,1),"Return":(13,0),"Escape":(27,0),"Tab":(9,0),"BackSpace":(8,0),"Delete":(46,1),"space":(32,0),"Left":(37,1),"Up":(38,1),"Right":(39,1),"Down":(40,1),"Home":(36,1),"End":(35,1),"Page_Up":(33,1),"Page_Down":(34,1)}
def win_vk(p):
 if p in WVK:return WVK[p]
 if len(p)>1 and p[0]=="F" and p[1:].isdigit() and 1<=int(p[1:])<=12:return (111+int(p[1:]),0)
 return (ord(p.upper()),0) if len(p)==1 and p.isalnum() else None
def win_key(keys):
 seq=[win_vk(p) for p in keys.split("+")]
 if any(v is None for v in seq):raise RuntimeError("unsupported_win_key:"+keys)
 win_send([_wki(vk,fl=ex) for vk,ex in seq]+[_wki(vk,fl=2|ex) for vk,ex in reversed(seq)])
def win_gdi_capture(tmp,cx,cy,cw,ch,mw,mb):
 u=win_u32();g=C.WinDLL("gdi32",use_last_error=True);gp=C.WinDLL("gdiplus",use_last_error=True);vp=C.c_void_p
 g.CreateCompatibleDC.argtypes=[vp];g.CreateCompatibleDC.restype=vp;g.DeleteDC.argtypes=[vp]
 g.CreateCompatibleBitmap.argtypes=[vp,C.c_int,C.c_int];g.CreateCompatibleBitmap.restype=vp
 g.SelectObject.argtypes=[vp,vp];g.SelectObject.restype=vp;g.DeleteObject.argtypes=[vp]
 g.BitBlt.argtypes=[vp,C.c_int,C.c_int,C.c_int,C.c_int,vp,C.c_int,C.c_int,C.c_uint32]
 g.SetStretchBltMode.argtypes=[vp,C.c_int];g.StretchBlt.argtypes=[vp,C.c_int,C.c_int,C.c_int,C.c_int,vp,C.c_int,C.c_int,C.c_int,C.c_int,C.c_uint32]
 g.GetDIBits.argtypes=[vp,vp,C.c_uint,C.c_uint,vp,vp,C.c_uint]
 gp.GdiplusStartup.argtypes=[C.POINTER(C.c_size_t),C.POINTER(_GSI),vp];gp.GdiplusShutdown.argtypes=[C.c_size_t]
 gp.GdipCreateBitmapFromHBITMAP.argtypes=[vp,vp,C.POINTER(vp)];gp.GdipDisposeImage.argtypes=[vp]
 gp.GdipSaveImageToFile.argtypes=[vp,C.c_wchar_p,C.POINTER(_GGU),C.POINTER(_GEPS)]
 tok=C.c_size_t(0);si=_GSI(v=1)
 if gp.GdiplusStartup(C.byref(tok),C.byref(si),None)!=0:return None,None
 hdc=u.GetDC(None);mdc=g.CreateCompatibleDC(hdc) if hdc else None;hb=g.CreateCompatibleBitmap(hdc,cw,ch) if mdc else None
 if not hb:
  if mdc:g.DeleteDC(mdc)
  if hdc:u.ReleaseDC(None,hdc)
  gp.GdiplusShutdown(tok);return None,None
 old=g.SelectObject(mdc,hb);sel=True
 try:
  if not g.BitBlt(mdc,0,0,cw,ch,hdc,cx,cy,0x00CC0020):return None,None
  tdc=g.CreateCompatibleDC(hdc);tb=g.CreateCompatibleBitmap(hdc,16,16);told=g.SelectObject(tdc,tb)
  g.SetStretchBltMode(tdc,4);g.StretchBlt(tdc,0,0,16,16,mdc,0,0,cw,ch,0x00CC0020)
  g.SelectObject(tdc,told)
  bih=_BIH(sz=C.sizeof(_BIH),w=16,h=-16,pl=1,bc=24);px=(C.c_ubyte*(16*16*3))()
  g.GetDIBits(tdc,tb,0,16,px,C.byref(bih),0);g.DeleteObject(tb);g.DeleteDC(tdc)
  fh=hashlib.sha256(bytes(px)).hexdigest()[:16]
  jclsid=_GGU(0x557CF401,0x1A04,0x11D3,(C.c_ubyte*8)(0x9A,0x73,0x00,0x00,0xF8,0x1E,0xF3,0x2E))
  qguid=_GGU(0x1D5BE4B5,0xFA4A,0x452D,(C.c_ubyte*8)(0x9C,0xDD,0x5D,0xB3,0x51,0x05,0xE7,0xEB))
  raw=None
  for tw,q in ((mw,68),(min(mw,1024),52),(min(mw,800),40),(min(mw,640),32)):
   sb=hb;sdc=None
   if cw>tw:
    nh=max(1,round(ch*tw/cw));sdc=g.CreateCompatibleDC(hdc);sb=g.CreateCompatibleBitmap(hdc,tw,nh);sold=g.SelectObject(sdc,sb)
    g.SetStretchBltMode(sdc,4);g.StretchBlt(sdc,0,0,tw,nh,mdc,0,0,cw,ch,0x00CC0020)
    g.SelectObject(sdc,sold);g.DeleteDC(sdc);sdc=True
   else:
    if sel:g.SelectObject(mdc,old);sel=False
   gi=vp(0);qv=C.c_ulong(q);eps=_GEPS(c=1);eps.p[0]=_GEP(g=qguid,n=1,t=4,v=C.addressof(qv))
   try:
    if gp.GdipCreateBitmapFromHBITMAP(sb,None,C.byref(gi))==0 and gp.GdipSaveImageToFile(gi,tmp,C.byref(jclsid),C.byref(eps))==0:
     raw=open(tmp,"rb").read()
   finally:
    if gi.value:gp.GdipDisposeImage(gi)
    if sdc:g.DeleteObject(sb)
    elif not sel:old=g.SelectObject(mdc,hb);sel=True
   if raw and len(raw)<=mb:break
  return raw,fh
 finally:
  if sel:g.SelectObject(mdc,old)
  g.DeleteObject(hb);g.DeleteDC(mdc);u.ReleaseDC(None,hdc);gp.GdiplusShutdown(tok)
def win_ps_capture(tmp,cx,cy,cw,ch,mw,mb):
 ps=("Add-Type -AssemblyName System.Drawing;try{Add-Type -MemberDefinition '[DllImport(\"user32.dll\")] public static extern bool SetProcessDpiAwarenessContext(IntPtr v);[DllImport(\"user32.dll\")] public static extern bool SetProcessDPIAware();' -Name U -Namespace H -PassThru|Out-Null;if(-not [H.U]::SetProcessDpiAwarenessContext([IntPtr](-4))){[void][H.U]::SetProcessDPIAware()}}catch{};"
  "$b=New-Object Drawing.Bitmap([int]$env:HCUA_CW,[int]$env:HCUA_CH);$g=[Drawing.Graphics]::FromImage($b);$g.CopyFromScreen([int]$env:HCUA_CX,[int]$env:HCUA_CY,0,0,$b.Size);$g.Dispose();"
  "$e=[Drawing.Imaging.ImageCodecInfo]::GetImageEncoders()|?{$_.MimeType -eq 'image/jpeg'};$m=New-Object IO.MemoryStream;"
  "foreach($st in @(@([int]$env:HCUA_MW,68),@(1024,52),@(800,40),@(640,32))){$tw=[Math]::Min([int]$env:HCUA_MW,$st[0]);$ep=New-Object Drawing.Imaging.EncoderParameters 1;$ep.Param[0]=New-Object Drawing.Imaging.EncoderParameter([Drawing.Imaging.Encoder]::Quality,[long]$st[1]);"
  "$i=$b;if($b.Width -gt $tw){$nh=[Math]::Max(1,[int][Math]::Round($b.Height*$tw/$b.Width));$i=New-Object Drawing.Bitmap $tw,$nh;$sg=[Drawing.Graphics]::FromImage($i);$sg.InterpolationMode=3;$sg.DrawImage($b,0,0,$tw,$nh);$sg.Dispose()};"
  "$m.SetLength(0);$i.Save($m,$e,$ep);if($i -ne $b){$i.Dispose()};if($m.Length -le [int]$env:HCUA_MB){break}}"
  "[IO.File]::WriteAllBytes($env:HCUA_OUT,$m.ToArray());$m.Dispose();$b.Dispose()")
 pe=os.environ.copy();pe.update({"HCUA_CX":str(cx),"HCUA_CY":str(cy),"HCUA_CW":str(cw),"HCUA_CH":str(ch),"HCUA_MW":str(mw),"HCUA_MB":str(mb),"HCUA_OUT":tmp})
 r=S.run(["powershell.exe","-NoProfile","-NonInteractive","-STA","-Command",ps],env=pe,capture_output=True,timeout=18)
 return (open(tmp,"rb").read(),"") if r.returncode==0 and os.path.exists(tmp) else (None,r.stderr.decode("utf8","ignore")[:220])
def desktop_capture(k,mw,mb,reg,tmp,tmp2):
 if k=="macos":
  if not mac_screen_allowed():return {"ok":False,"error":"capture_failed","hint":"Enable Screen Recording permission for Hivra in macOS System Settings -> Privacy & Security -> Screen Recording."}
  sw,sh=mac_logical();win=mac_front_app();crop=map_region(reg,sw,sh)
  r=S.run(["/usr/sbin/screencapture","-x"]+([f"-R{crop[0]},{crop[1]},{crop[2]},{crop[3]}"] if crop else [])+["-t","jpg",tmp],capture_output=True,timeout=15)
  if r.returncode!=0 or not os.path.exists(tmp):return {"ok":False,"error":"capture_failed","hint":r.stderr.decode("utf8","ignore")[:220]}
  raw=open(tmp,"rb").read();pw,ph=dims(raw)
  if not sw:sw,sh=pw,ph
  for w,q in ((mw,65),(min(mw,1024),52),(min(mw,800),42),(min(mw,640),35)):
   S.run(["/usr/bin/sips","-s","formatOptions",str(q)]+(["-Z",str(w)] if max(pw,ph)>w else [])+[tmp],capture_output=True,timeout=10)
   raw=open(tmp,"rb").read()
   if len(raw)<=mb:break
  return {"ok":True,"raw":raw,"sw":sw,"sh":sh,"win":win,"mime":"image/jpeg","crop":crop,"fhash":hashlib.sha256(raw).hexdigest()[:16],"k":"macos","disp":"macos"}
 sw,sh=win_screen_size();win=win_front_app()
 if sw<=0 or sh<=0:return {"ok":False,"error":"no_desktop_display","hint":"Windows desktop is locked or unavailable. Unlock the interactive session to allow screen capture."}
 crop=map_region(reg,sw,sh);cx,cy,cw,ch=crop if crop else (0,0,sw,sh)
 raw=fhash=None
 try:
  from PIL import ImageGrab
  raw,fhash=pil_jpg_mem(ImageGrab.grab(bbox=(cx,cy,cx+cw,cy+ch)).convert("RGB"),mw,mb)
 except Exception:
  try:raw,fhash=win_gdi_capture(tmp,cx,cy,cw,ch,mw,mb)
  except Exception:raw=None
  if not raw:
   raw,err=win_ps_capture(tmp,cx,cy,cw,ch,mw,mb)
   if raw is None:return {"ok":False,"error":"capture_failed","hint":err or "Windows screen capture failed."}
   fhash=hashlib.sha256(raw).hexdigest()[:16]
 return {"ok":True,"raw":raw,"sw":sw,"sh":sh,"win":win,"mime":"image/jpeg","crop":crop,"fhash":fhash,"k":"windows","disp":"primary"}
def run_desktop_step(k,sw,sh,iw,ih,act):
 t=act["type"]
 if k=="windows":
  if t in ("click","double_click","triple_click","right_click","move","drag","scroll") and (not sw or not sh):fail("desktop_input_unavailable","Windows desktop is locked or unavailable.")
  if t in ("click","double_click","triple_click","right_click","move"):mx,my=sc(act["x"],act["y"],iw,ih,sw,sh);win_mouse(t,mx,my,sw,sh);return mx,my,0.06
  if t=="drag":x1,y1=sc(act["fromX"],act["fromY"],iw,ih,sw,sh);mx,my=sc(act["toX"],act["toY"],iw,ih,sw,sh);win_drag(x1,y1,mx,my,sw,sh);return mx,my,0.10
  if t=="type":win_type(act["text"]);return None,None,0.08
  if t=="key":win_key(act["keys"]);return None,None,0.06
  if t=="scroll":mx,my=sc(act["x"],act["y"],iw,ih,sw,sh);win_scroll(mx,my,act["direction"],act.get("amount",3),sw,sh);return mx,my,0.08
  fail("unsupported_desktop_action")
 if not mac_ax_trusted():fail("desktop_input_unavailable","Enable Accessibility permission for Hivra in macOS System Settings -> Privacy & Security -> Accessibility.")
 if t in ("click","double_click","triple_click","right_click","move","drag","scroll") and (not sw or not sh):fail("desktop_input_unavailable","macOS primary display is locked or unavailable.")
 if t in ("click","double_click","triple_click","right_click","move"):
  mx,my=sc(act["x"],act["y"],iw,ih,sw,sh)
  if W("cliclick"):rok(["cliclick",f"{ {'click':'c','double_click':'dc','triple_click':'tc','right_click':'rc','move':'m'}[t] }:{mx},{my}"])
  else:mac_mouse(t,mx,my)
  return mx,my,0.06
 if t=="drag":x1,y1=sc(act["fromX"],act["fromY"],iw,ih,sw,sh);mx,my=sc(act["toX"],act["toY"],iw,ih,sw,sh);mac_drag(x1,y1,mx,my);return mx,my,0.10
 if t=="type":mac_type(act["text"]);return None,None,0.08
 if t=="key":
  cm={"Return":36,"Escape":53,"Tab":48,"BackSpace":51,"Delete":117,"space":49,"Up":126,"Down":125,"Left":123,"Right":124,"Home":115,"End":119,"Page_Up":116,"Page_Down":121,"F1":122,"F2":120,"F3":99,"F4":118,"F5":96,"F6":97,"F7":98,"F8":100,"F9":101,"F10":109,"F11":103,"F12":111}
  ps=act["keys"].split("+");ky,ms=ps[-1],ps[:-1];mp={"ctrl":"control down","alt":"option down","shift":"shift down","super":"command down","meta":"command down"}
  us=(" using {"+", ".join(mp[m] for m in ms if m in mp)+"}") if ms else ""
  rok(["/usr/bin/osascript","-e",f'on run argv\ntell application "System Events" to {f"key code {cm[ky]}{us}" if ky in cm else f"keystroke (item 1 of argv){us}"}\nend run',ky]);return None,None,0.06
 if t=="scroll":mx,my=sc(act["x"],act["y"],iw,ih,sw,sh);mac_scroll(mx,my,act["direction"],act.get("amount",3));return mx,my,0.08
 fail("desktop_input_unavailable","Action not supported on macOS.")`;

const CUA_MAIN_PY = String.raw`def det(prefer_wayland=False):
 if prefer_wayland in _DC:return _DC[prefer_wayland]
 e=os.environ.copy();s=platform.system()
 if s=="Darwin":res=(e,"macos","macos")
 elif s=="Windows":res=(e,"windows","primary")
 else:
  u=os.getuid();we,wd=det_wayland(e,u);xe,xd=det_x11(e,u)
  wl=e.get("XDG_SESSION_TYPE","").lower()=="wayland" or bool(we and (we.get("HYPRLAND_INSTANCE_SIGNATURE") or we.get("SWAYSOCK")))
  wc=bool(we and any(W(b) for b in ("grim","spectacle","gnome-screenshot")))
  wi=bool(we and (any(W(b) for b in ("ydotool","dotool","wtype")) or (we.get("HYPRLAND_INSTANCE_SIGNATURE") and W("hyprctl"))))
  if prefer_wayland:
   if (wc and (wl or not xe)) or (we and W("grim")):res=(we,"wayland",wd)
   else:res=(xe,"x11",xd) if xe else ((we,"wayland",wd) if we else (e,None,None))
  elif wl and wi:res=(we,"wayland",wd)
  elif xe and W("xdotool"):res=(xe,"x11",xd)
  elif wi or we:res=(we,"wayland",wd)
  else:res=(xe,"x11",xd) if xe else (e,None,None)
 _DC[prefer_wayland]=res;return res
def screen_size(env,k):
 if k=="x11":return x11_screen_size(env)
 if k=="wayland":return wl_screen_size(env)
 if k=="macos" and "mac_logical" in globals():return mac_logical()
 if k=="windows" and "win_screen_size" in globals():return win_screen_size()
 return 0,0
def capture(mw,mb,reg=None):
 t0=time.monotonic();env,k,disp=det(prefer_wayland=True)
 if not k:return {"ok":False,"error":"no_desktop_display","hint":"No active desktop display found on this computer."}
 tdir=tempfile.mkdtemp(prefix="hivra-cua-")
 tmp,rtmp,tmp2=os.path.join(tdir,"out.jpg"),os.path.join(tdir,"raw.png"),os.path.join(tdir,"out2.jpg")
 try:
  r=desktop_capture(k,mw,mb,reg,tmp,tmp2) if (k in ("macos","windows") and "desktop_capture" in globals()) else linux_capture(env,k,disp,mw,mb,reg,tmp,rtmp,tmp2)
  if not r.get("ok"):return r
  raw,sw,sh,crop=r["raw"],r["sw"],r["sh"],r["crop"]
  if len(raw)>mb:return {"ok":False,"error":"screenshot_too_large","hint":f"Compressed frame was {len(raw)} bytes (limit {mb})."}
  iw,ih=dims(raw)
  if not iw:iw,ih=sw,sh
  res={"ok":True,"imageDataUrl":f"data:{r['mime']};base64,"+base64.b64encode(raw).decode("ascii"),"screenWidth":sw,"screenHeight":sh,"imageWidth":iw,"imageHeight":ih,"display":f"{r['k']}:{r['disp']}","activeWindow":r["win"],"bytes":len(raw),"frameHash":r["fhash"],"captureMs":int((time.monotonic()-t0)*1000)}
  if crop:res.update({"cropOriginX":crop[0],"cropOriginY":crop[1],"cropWidth":crop[2],"cropHeight":crop[3]})
  return res
 finally:shutil.rmtree(tdir,ignore_errors=True)
def run_step(env,k,disp,sw,sh,iw,ih,act):
 t=act["type"]
 if t=="wait":time.sleep(max(0.1,min(5.0,int(act.get("ms",1000))/1000.0)));return None,None,0.0
 if not k:fail("no_desktop_display","No active desktop display found on this computer.")
 if t=="open_url":
  u=act["url"]
  if k=="macos":S.Popen(["/usr/bin/open",u],stdout=S.DEVNULL,stderr=S.DEVNULL)
  elif k=="windows":os.startfile(u)
  else:
   br=next((b for b in ("google-chrome","chromium","chromium-browser","firefox","xdg-open") if W(b)),None)
   if not br:fail("desktop_browser_missing","No browser launcher found on this computer.")
   S.Popen([br,u],env=env,stdout=S.DEVNULL,stderr=S.DEVNULL,start_new_session=True)
  return None,None,1.2
 if k=="x11":return run_x11(env,sw,sh,iw,ih,act)
 if k=="wayland":return run_wl(env,sw,sh,iw,ih,act)
 if k in ("macos","windows") and "run_desktop_step" in globals():return run_desktop_step(k,sw,sh,iw,ih,act)
 fail("desktop_input_unavailable")
try:
 t_start=time.monotonic()
 req=json.loads(sys.argv[1]) if len(sys.argv)>1 else {}
 mode=req.get("mode") or ("act" if ("steps" in req or "action" in req) else "capture")
 mw,mb=int(req.get("maxWidth",1280)),int(req.get("maxBytes",135000))
 if mode=="capture":out(capture(mw,mb,req.get("region")))
 steps=req.get("steps") or ([req["action"]] if "action" in req else [])
 if not steps:fail("invalid_desktop_action")
 env,k,disp=det(prefer_wayland=False);iw,ih=int(req.get("imageWidth") or 0),int(req.get("imageHeight") or 0)
 sw,sh=screen_size(env,k) if k else (0,0);lmx=lmy=None;lset=0.0;lt=steps[-1]["type"]
 for idx,step in enumerate(steps):
  mx,my,st=run_step(env,k,disp,sw,sh,iw,ih,step)
  if mx is not None:lmx,lmy=mx,my
  lset=st
  if idx<len(steps)-1 and st>0:time.sleep(st)
 ca=bool(req.get("captureAfter",False));wa=req.get("waitAfterMs")
 if wa is not None:
  w_=max(0.0,min(3.0,int(wa)/1000.0))
  if w_>0:time.sleep(w_)
 elif ca:
  ex=lset if lt=="open_url" else (0.0 if lt=="wait" else (0.08 if lt=="move" else (0.15 if lt in ("click","double_click","triple_click","right_click","key","scroll") else 0.22)))
  if ex>0:time.sleep(ex)
 elif lt=="open_url":time.sleep(0.8)
 res={"ok":True,"action":lt,"completedSteps":len(steps),"display":f"{k}:{disp}" if k else "none","durationMs":int((time.monotonic()-t_start)*1000)}
 if lmx is not None:res["mappedX"],res["mappedY"]=lmx,lmy
 if ca:
  shot=capture(mw,mb,None)
  if shot.get("ok"):shot.pop("ok",None);res["screenshot"]=shot
  else:res["captureWarning"]=shot.get("hint") or shot.get("error") or "capture_failed"
 out(res)
except Exception as ex:fail("desktop_action_failed",str(ex)[:220])`;

/** Linux-only CUA program (X11 + Wayland) for cloud_computer & gvisor_sandbox (keeps huge headroom under 16 KiB Proxmox/gVisor argv ceilings). */
export const CUA_LINUX_PROGRAM_PY = [CUA_CORE_PY, CUA_LINUX_PY, CUA_MAIN_PY].join("\n");

/** Full cross-platform CUA program (macOS + Windows + Linux X11/Wayland) for home_computer targets. */
export const CUA_PROGRAM_PY = [CUA_CORE_PY, CUA_LINUX_PY, CUA_MAC_WIN_PY, CUA_MAIN_PY].join("\n");
export const CUA_CAPTURE_PY = CUA_PROGRAM_PY;
export const CUA_ACTION_PY = CUA_PROGRAM_PY;
