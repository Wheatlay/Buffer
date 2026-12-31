"use strict";
/* Airflow and heat in the case as a real fluid simulation on the graphics card (WebGL2). Used by the Fans page's stage;
   fans-air.js is the light estimate for cards that cannot run this. Units are real: cm, seconds, cm/s, kelvin above the
   room, watts. It is shown in slow motion (SLOW), because real air crosses a case in a fraction of a second.

   Incompressible Navier-Stokes on a staggered grid (velocities on the cells' faces), 3D fields kept in 2D atlas textures:
   1. advection, semi-Lagrangian with a MacCormack correction (keeps the small eddies);
   2. forces: fans as a pressure curve (full pressure against a blocked fan, none at free flow) with swirl, drag in fins and
      mesh, buoyancy of warm air;
   3. projection: pressure by red-black SOR, warm started, zero at the open edge of the domain, walls let nothing through;
   4. heat, moved face by face (finite volumes, so none is made or lost): the parts' watts go into the air in their heatsinks where it flows (in proportion to its speed; still air between
      fins takes up little), and the air carries them.
   The heatsinks are made of plates (slots.parts, fans-stage.js): air passes along them, hardly across. Bases, back plates,
   the pump and the card's shroud are solid.
   The case has walls with holes: a fan where one stands, mesh where a place is empty (air leaks there, as in a real case).
   Not modelled: cables, drives, the power supply, radiation, heat through the walls. */

(function () {
  const SLOW = 0.2, RHO_C = 1.2e-6 * 1005;       // slow motion; J per cm3 and kelvin
  const LEVELS = { low: { h: 1.5, it: 14, parts: 128 }, medium: { h: 1.0, it: 18, parts: 200 }, high: { h: 0.7, it: 24, parts: 300 }, ultra: { h: 0.45, it: 32, parts: 480 } };
  const PAD = 9, ROOM = 22, MAXF = 24, MAXO = 32;

  const COMMON = `#version 300 es
precision highp float; precision highp int; precision highp sampler2D;
uniform ivec3 N; uniform int C; uniform float dt, h;
ivec3 cell(){ivec2 f=ivec2(gl_FragCoord.xy),t=f/N.xy;return ivec3(f-t*N.xy,t.y*C+t.x);}
bool inN(ivec3 p){return all(greaterThanEqual(p,ivec3(0)))&&all(lessThan(p,N));}
vec4 F(sampler2D s,ivec3 p){p=clamp(p,ivec3(0),N-1);return texelFetch(s,ivec2(p.z%C*N.x+p.x,p.z/C*N.y+p.y),0);}
vec4 S(sampler2D s,vec3 q){float z=clamp(q.z-.5,0.,float(N.z-1));int a=int(z),b=min(a+1,N.z-1);vec2 xy=clamp(q.xy,vec2(.5),vec2(N.xy)-.5),sz=vec2(N.x*C,N.y*((N.z+C-1)/C));
  return mix(texture(s,(vec2(a%C*N.x,a/C*N.y)+xy)/sz),texture(s,(vec2(b%C*N.x,b/C*N.y)+xy)/sz),fract(z));}
vec3 V(sampler2D s,vec3 q){return vec3(S(s,q+vec3(.5,0,0)).x,S(s,q+vec3(0,.5,0)).y,S(s,q+vec3(0,0,.5)).z);}
bool solid(vec4 m){return m.r>63.;}
const ivec3 E[3]=ivec3[3](ivec3(1,0,0),ivec3(0,1,0),ivec3(0,0,1));
`;
  const QUAD = "#version 300 es\nvoid main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);gl_Position=vec4(p*2.-1.,0,1);}";
  const BACK = `uniform sampler2D vel;
vec3 trace(vec3 q,float s){vec3 k=V(vel,q)/h;return q-s*dt*V(vel,q-.5*s*dt*k)/h;}
`;
  const COMMON_VS = COMMON.replace(/^ivec3 cell.*$/m, "");   // gl_FragCoord does not exist there
  const FS = {
    // first half of MacCormack: a plain semi-Lagrangian step
    advV: BACK + `out vec4 o;void main(){ivec3 p=cell();o=vec4(0);if(p.z>=N.z)return;vec4 r=vec4(0);for(int c=0;c<3;c++){vec3 off=vec3(.5)-vec3(E[c])*.5;vec3 b=trace(vec3(p)+off,1.);r[c]=S(vel,b+vec3(E[c])*.5)[c];}o=r;}`,
    // second half: the error of going there and back, limited to the values around the starting point
    corV: BACK + `uniform sampler2D hat;out vec4 o;void main(){ivec3 p=cell();o=vec4(0);if(p.z>=N.z)return;vec4 r=vec4(0);for(int c=0;c<3;c++){vec3 e=vec3(E[c])*.5,q=vec3(p)+vec3(.5)-e;
  float hh=F(hat,p)[c],v0=F(vel,p)[c],back=S(hat,trace(q,-1.)+e)[c];ivec3 b=ivec3(floor(trace(q,1.)+e-.5));float lo=1e9,hi=-1e9;
  for(int i=0;i<8;i++){float v=F(vel,b+ivec3(i&1,(i>>1)&1,i>>2))[c];lo=min(lo,v);hi=max(hi,v);}r[c]=clamp(hh+.5*(v0-back),lo,hi);}o=r;}`,
    // warmth (x) and smoke (y): what leaves a cell through a face enters its neighbour, so no heat is made or lost on the way
    // (a semi-Lagrangian step with a correction made heat out of nothing at fins and walls). Second order, van Leer limited
    heat: `uniform sampler2D vel,T,mask;uniform float heat[3],part[3];uniform float smoke;out vec4 o;
vec2 Q(ivec3 q){return inN(q)?F(T,q).xy:vec2(0);}
vec2 flux(ivec3 b,int c,ivec3 at){float u=clamp(F(vel,at)[c]*dt/h,-.5,.5);ivec3 e=E[c],a=b-e;vec2 up,dn,uu;if(u>0.){up=Q(a);dn=Q(b);uu=Q(a-e);}else{up=Q(b);dn=Q(a);uu=Q(b+e);}
  vec2 d=dn-up,g=up-uu,m=max(d*g,vec2(0)),k=d+g;k+=vec2(equal(k,vec2(0)))*1e-9;return u*(up+(1.-abs(u))*m/k);}
void main(){ivec3 p=cell();o=vec4(0);if(p.z>=N.z)return;vec4 m=F(mask,p);
  if(solid(m)){float n=0.;for(int c=0;c<3;c++)for(int s=-1;s<2;s+=2){ivec3 q=p+E[c]*s;if(!solid(F(mask,q))){o+=F(T,q);n+=1.;}}o/=max(n,1.);return;}
  vec2 t=F(T,p).xy;for(int c=0;c<3;c++)t+=flux(p,c,p)-flux(p+E[c],c,p+E[c]);
  if(m.b>.5)t.x+=heat[int(m.b)]*dt*(length(V(vel,vec3(p)+.5))+2.)*max(0.,1.-F(T,p).x/part[int(m.b)]);t=max(t,vec2(0));t.y*=exp(-.25*dt);if(smoke>0.&&m.a>99.)t.y=max(t.y,smoke);o.xy=t;}`,
    force: `uniform sampler2D vel,mask,T,drag;uniform vec4 fd[${MAXF}];uniform vec4 fc[${MAXF}];uniform vec3 up;out vec4 o;void main(){ivec3 p=cell();o=vec4(0);if(p.z>=N.z)return;
  vec4 A=F(mask,p),v=F(vel,p);float tp=F(T,p).x;for(int c=0;c<3;c++){ivec3 q=p-E[c];vec4 B=F(mask,q);if(solid(A)||solid(B)){v[c]=0.;continue;}
  int id=int(max(mod(A.a,100.),mod(B.a,100.)));float u=v[c],d=.5*(F(drag,p)[c]+F(drag,q)[c]);
  if(id>0){vec4 D=fd[id-1],K=fc[id-1];vec3 r=(vec3(p)+vec3(.5)-vec3(E[c])*.5)*h-K.xyz;r-=D.xyz*dot(r,D.xyz);float l=max(length(r),.3);
    vec3 t=D.xyz*D.w+cross(D.xyz,r/l)*D.w*.22;u=(u+K.w*t[c]*dt)/(1.+K.w*dt);}
  u=u/(1.+d*dt)+up[c]*dt*3.29*.5*(tp+F(T,q).x);v[c]=u;}o=vec4(v.xyz,0);}`,
    div: `uniform sampler2D vel;out vec4 o;void main(){ivec3 p=cell();o=vec4(0);if(p.z>=N.z)return;vec3 a=F(vel,p).xyz;float d=0.;for(int c=0;c<3;c++)d+=F(vel,p+E[c])[c]-a[c];o=vec4(d*h);}`,
    sor: `uniform sampler2D P,D,mask;uniform int par;uniform float w;out vec4 o;void main(){ivec3 p=cell();o=vec4(0);if(p.z>=N.z)return;float old=F(P,p).x;o.x=old;if(((p.x+p.y+p.z+par)&1)==1)return;
  int b=int(F(mask,p).r);if(b>63){o.x=0.;return;}float s=0.,n=0.;for(int i=0;i<6;i++)if((b>>i&1)==1){ivec3 q=p+E[i>>1]*((i&1)*2-1);n+=1.;if(inN(q))s+=F(P,q).x;}
  o.x=n>0.?mix(old,(s-F(D,p).x)/n,w):0.;}`,
    grad: `uniform sampler2D vel,P,mask;out vec4 o;void main(){ivec3 p=cell();o=vec4(0);if(p.z>=N.z)return;vec4 v=F(vel,p);float a=F(P,p).x;bool s=solid(F(mask,p));
  for(int c=0;c<3;c++){ivec3 q=p-E[c];if(s||(inN(q)&&solid(F(mask,q)))){v[c]=0.;continue;}v[c]-=(a-(inN(q)?F(P,q).x:0.))/h;}o=clamp(v,-2000.,2000.);}`,
    // particles: x y z in cells, w = time left. Most start in front of an intake, half of those far around it: that shows air
    // coming from the side, or straight from an exhaust next to it
    part: `uniform sampler2D vel,mask,pos;uniform float seed;uniform vec4 src[${MAXO}];uniform vec4 srcA[${MAXO}];uniform int nsrc;uniform vec3 blo,bhi;out vec4 o;
uint s0;float R(){s0=s0*747796405u+2891336453u;uint w=((s0>>((s0>>28u)+4u))^s0)*277803737u;return float((w>>22u)^w)/4294967295.;}
void main(){ivec2 f=ivec2(gl_FragCoord.xy);vec4 p=texelFetch(pos,f,0);s0=uint(f.x)+uint(f.y)*1973u+uint(seed*9277.)*26699u;R();R();
  vec3 k=V(vel,p.xyz)/h;p.xyz+=dt*V(vel,p.xyz+.5*dt*k)/h;p.w-=dt;ivec3 c=ivec3(floor(p.xyz));
  if(p.w<=0.||!inN(c)||solid(F(mask,c))){int i=int(R()*float(nsrc));vec3 q;
    if(nsrc>0&&R()<.72){vec4 a=srcA[i];vec3 n=a.xyz,u=normalize(cross(n,abs(n.y)<.9?vec3(0,1,0):vec3(1,0,0))),w=cross(n,u);float t=R()*6.2832,wide=R()<.5?1.:0.,r=src[i].w*sqrt(R())*(1.+1.6*wide);q=(src[i].xyz+(u*cos(t)+w*sin(t))*r-n*(1.5+R()*(4.+7.*wide)))/h;}
    else q=mix(blo,bhi,vec3(R(),R(),R()))/h;p=vec4(q,.25+R()*1.1);}o=p;}`,
    // per opening: flow (cm3/s, positive = the fan's way), its warmth, mean speed; then samples of the air inside
    stat: `uniform sampler2D vel,mask,T;uniform vec4 src[${MAXO}];uniform vec4 srcA[${MAXO}];uniform vec3 blo,bhi,hlo[2],hhi[2];uniform float part[3];out vec4 o;
void main(){int i=int(gl_FragCoord.x);o=vec4(0);if(i<${MAXO}){vec3 n=srcA[i].xyz;if(dot(n,n)<.5)return;vec3 u=normalize(cross(n,abs(n.y)<.9?vec3(0,1,0):vec3(1,0,0))),w=cross(n,u);float R=src[i].w,q=0.,e=0.;
    for(int k=0;k<160;k++){float a=float(k)*2.39996,r=R*sqrt((float(k)+.5)/160.);vec3 x=(src[i].xyz+(u*cos(a)+w*sin(a))*r+n*srcA[i].w)/h;float v=dot(V(vel,x),n);q+=v;e+=v*S(T,x).x;}
    float A=3.14159*R*R/160.;o=vec4(q*A,e*A,0,1);}
  else if(i>=64){int id=i-63;float c=0.;for(int k=0;k<1200;k++){float j=float(k)+.5;ivec3 x=ivec3(mix(hlo[id-1],hhi[id-1],fract(vec3(j*.8191725,j*.6710436,j*.5497005)))/h);vec4 m=F(mask,x);if(solid(m)||int(m.b)!=id)continue;o.x+=(length(V(vel,vec3(x)+.5))+2.)*max(0.,1.-F(T,x).x/part[id]);c+=1.;}o=vec4(o.x/max(c,1.),c,0,1);}
  else{int k0=(i-${MAXO})*128;float c=0.;for(int k=0;k<128;k++){float j=float(k0+k)+.5;vec3 x=mix(blo,bhi,fract(vec3(j*.8191725,j*.6710436,j*.5497005)))/h;if(solid(F(mask,ivec3(x))))continue;
    float s=length(V(vel,x));o.xyz+=vec3(s,S(T,x).x,s<12.?1.:0.);c+=1.;}o.w=c;}}`,
    copy: `uniform sampler2D T;out vec4 o;void main(){o=texture(T,gl_FragCoord.xy/vec2(textureSize(T,0)));}`,
  };
  // pictures: the stage's camera (3D, or one of its flat views)
  const CAMU = `uniform vec3 cc,cf,cr,cu,org;uniform vec4 cp;uniform int flat2;
vec4 PJ(vec3 w){vec3 d=w-cc;return flat2==0?vec4(dot(d,cr)*cp.x,dot(d,cu)*cp.y,0.,dot(d,cf)):vec4(dot(d,cr)*cp.x,dot(d,cu)*cp.y,0.,1.);}
`;
  const RAMP = `vec3 ramp(float x){x=clamp(x,0.,1.);return x<.5?mix(vec3(.776,.957,.196),vec3(1.,.706,.329),x*2.):mix(vec3(1.,.706,.329),vec3(1.,.3,.2),x*2.-1.);}
`;
  const LINE_VS = COMMON_VS + CAMU + `uniform sampler2D pos,vel,T;uniform int PW;uniform float tail,span,amp;out vec4 col;` + RAMP + `
void main(){int id=gl_VertexID/2;vec4 p=texelFetch(pos,ivec2(id%PW,id/PW),0);vec3 v=V(vel,p.xyz);float s=length(v);vec3 q=p.xyz-((gl_VertexID&1)==1?v*tail/h:vec3(0));
  gl_Position=PJ(q*h+org);float a=amp*smoothstep(1.,60.,s)*(.35+.65*smoothstep(20.,220.,s))*smoothstep(0.,.12,p.w);if((gl_VertexID&1)==1)a=0.;col=vec4(ramp(S(T,p.xyz).x/span)*a,a);}`;
  const VOL = COMMON + CAMU + `uniform sampler2D T,mask;uniform vec2 res;uniform float span,heatA,smokeA;uniform vec3 blo,bhi;out vec4 o;` + RAMP + `
void main(){vec2 n=gl_FragCoord.xy/res*2.-1.;vec3 ro,rd;if(flat2==0){ro=cc;rd=normalize(cf+cr*n.x/cp.x+cu*n.y/cp.y);}else{ro=cc+cr*n.x/cp.x+cu*n.y/cp.y-cf*200.;rd=cf;}
  vec3 lo=org,hi=org+vec3(N)*h,a=(lo-ro)/rd,b=(hi-ro)/rd,mn=min(a,b),mx=max(a,b);float t0=max(max(mn.x,mn.y),max(mn.z,0.)),t1=min(mx.x,min(mx.y,mx.z));o=vec4(0);if(t1<=t0)return;
  const int K=88;float st=(t1-t0)/float(K),j=fract(sin(dot(gl_FragCoord.xy,vec2(12.9898,78.233)))*43758.5453);float tr=1.;vec3 c=vec3(0);
  for(int i=0;i<K;i++){vec3 q=(ro+rd*(t0+(float(i)+j)*st)-org)/h;vec4 v=S(T,q);float x=clamp(v.x/span,0.,1.2),d=heatA*x*x*.10*st,s=smokeA*v.y*.05*st;float al=1.-exp(-d-s);
    c+=tr*al*(d*ramp(.25+x*.75)+s*vec3(.62,.67,.56))/max(d+s,1e-5);tr*=1.-al;if(tr<.02)break;}o=vec4(c,1.-tr);}`;
  const SL_VS = COMMON_VS + CAMU + `uniform vec3 s0,su,sv;out vec3 q;void main(){vec3 w=s0+su*float(gl_VertexID&1)+sv*float(gl_VertexID>>1);q=(w-org)/h;gl_Position=PJ(w);}`;
  const SL_FS = COMMON + `uniform sampler2D vel,P,T,mask;uniform int what;uniform float pscale;uniform vec3 blo,bhi;in vec3 q;out vec4 o;` + RAMP + `
void main(){ivec3 c=ivec3(floor(q));if(solid(F(mask,c))){o=vec4(.09,.1,.08,1)*.9;return;}float x;vec3 k;
  if(what==0){x=clamp(length(V(vel,q))/260.,0.,1.);k=mix(vec3(.05,.06,.045),ramp(x*1.15-.15),smoothstep(0.,.3,x));}
  else{x=clamp(S(P,q).x*pscale,-1.,1.);k=x>0.?mix(vec3(.06),vec3(1.,.55,.25),x):mix(vec3(.06),vec3(.45,.8,1.),-x);}
  float iso=what==1?smoothstep(.0,.09,abs(fract(x*8.)-.5)-.41):0.;vec3 w=q*h,e=max(blo-w,w-bhi);float far=smoothstep(3.5,-.5,max(e.x,max(e.y,e.z)))*.92;if(what==1&&far<.9)far*=abs(x);o=vec4(k+iso*.25*step(.9,far),1.)*far;}`;

  function supported() {
    if (supported.v !== undefined) return supported.v;
    try {
      const gl = document.createElement("canvas").getContext("webgl2");
      const e = gl && gl.getExtension("WEBGL_debug_renderer_info"), name = e ? gl.getParameter(e.UNMASKED_RENDERER_WEBGL) : "";
      supported.v = !!gl && !!gl.getExtension("EXT_color_buffer_float") && !/swiftshader|basic render|llvmpipe/i.test(name);
      const l = gl && gl.getExtension("WEBGL_lose_context"); if (l) l.loseContext();
    } catch (_) { supported.v = false; }
    return supported.v;
  }

  /** `slots` = the stage's places (buildSlots), `walls` = the case has panels (not an open frame) */
  function create({ slots, walls = true, quality = "auto" }) {
    const cv = document.createElement("canvas"), gl = cv.getContext("webgl2", { alpha: true, premultipliedAlpha: true, antialias: false, powerPreference: "high-performance", preserveDrawingBuffer: false });
    if (!gl || !gl.getExtension("EXT_color_buffer_float")) throw new Error("no float textures");
    gl.getExtension("OES_texture_float_linear");
    const lo = slots.box.lo, hi = slots.box.hi, org = [0, 0, 0]; let pad = [];
    /** how much of the room is simulated on each side of the case, [low, high] per axis: more where one side has fans blowing both ways, so the air can turn round above them */
    function room(fans) {
      const p = lo.map((_, d) => [0, 1].map((e) => { const at = fans.filter((f) => f.kind !== "int" && Math.abs(f.a[d]) > 0.5 && (f.c[d] > (lo[d] + hi[d]) / 2) === !!e); return at.some((f) => f.kind === "in") && at.some((f) => f.kind === "out") ? ROOM : PAD; }));
      const other = p.join() !== pad.join(); pad = p; lo.forEach((v, d) => { org[d] = v - p[d][0]; }); return other;
    }
    room([]);
    const progs = {}, fbo = gl.createFramebuffer(), vao = gl.createVertexArray(); gl.bindVertexArray(vao);
    function prog(vs, fs, name) {
      const p = gl.createProgram();
      for (const [ty, src] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) { const s = gl.createShader(ty); gl.shaderSource(s, src); gl.compileShader(s); if (!gl.getShaderParameter(s, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(name + ": " + gl.getShaderInfoLog(s)); gl.attachShader(p, s); }
      gl.linkProgram(p); if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(name + ": " + gl.getProgramInfoLog(p));
      const u = {}; for (let i = 0, n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS); i < n; i++) { const a = gl.getActiveUniform(p, i), k = a.name.replace("[0]", ""); u[k] = [gl.getUniformLocation(p, a.name), a.type]; }
      return { p, u };
    }
    for (const k in FS) progs[k] = prog(QUAD, (k === "copy" ? "#version 300 es\nprecision highp float;" : COMMON) + FS[k], k);
    progs.line = prog(LINE_VS, "#version 300 es\nprecision highp float;in vec4 col;out vec4 o;void main(){o=col;}", "line");
    progs.vol = prog(QUAD, VOL, "vol"); progs.slice = prog(SL_VS, SL_FS, "slice");

    let G = null, scene = { fans: [], heat: [], ambient: 25 }, opens = [], smoke = 0, seed = 0, simT = 0, cur = null, statBuf = null, statSync = null, volT = null, lastFence = null;
    const outlets = new Map(), info = { inflow: 0, outflow: 0, leak: 0, watts: 0, carried: 0, air: 0, still: 0, exchange: 0, cells: 0, level: "", ms: 0, simT: 0 };

    const tex = (w, h2, i, f, ty, lin, data = null) => { const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t); gl.texImage2D(gl.TEXTURE_2D, 0, i, w, h2, 0, f, ty, data); const m = lin ? gl.LINEAR : gl.NEAREST; gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, m); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, m); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE); return { t, w, h: h2 }; };
    function use(p, U) {
      gl.useProgram(p.p); let unit = 0;
      const all = Object.assign({ N: G.N, C: G.C, h: G.h, dt: G.dt, org }, U);
      for (const k in all) {
        const u = p.u[k]; if (!u) continue; const v = all[k], [l, ty] = u;
        if (ty === gl.SAMPLER_2D) { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, v.t); gl.uniform1i(l, unit++); }
        else if (ty === gl.INT_VEC3) gl.uniform3iv(l, v); else if (ty === gl.INT) gl.uniform1i(l, v);
        else if (ty === gl.FLOAT) (v.length !== undefined ? gl.uniform1fv(l, v) : gl.uniform1f(l, v));
        else if (ty === gl.FLOAT_VEC2) gl.uniform2fv(l, v); else if (ty === gl.FLOAT_VEC3) gl.uniform3fv(l, v); else gl.uniform4fv(l, v);
      }
    }
    function pass(name, target, U) {
      use(progs[name], U); gl.bindFramebuffer(gl.FRAMEBUFFER, fbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.t, 0);
      gl.viewport(0, 0, target.w, target.h); gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    function drop() { if (G) { for (const k of Object.keys(G.X)) gl.deleteTexture(G.X[k].t); G = null; } }
    function build(level) {
      drop();
      const L = LEVELS[level], h0 = L.h, N = lo.map((v, i) => Math.ceil((hi[i] - v + pad[i][0] + pad[i][1]) / h0)), C = Math.max(1, Math.round(Math.sqrt((N[2] * N[1]) / N[0]))), W = N[0] * C, H = N[1] * Math.ceil(N[2] / C);
      const half = (d) => (d ? [gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT, true] : [gl.R32F, gl.RED, gl.FLOAT, false]);
      const X = {}; for (const k of ["v0", "v1", "v2"]) X[k] = tex(W, H, ...half(true));
      // 32 bits for warmth: half floats round a little away in every cell and step, which lost nearly half of the watts
      const lin = !!gl.getExtension("OES_texture_float_linear"); for (const k of ["t0", "t1"]) X[k] = tex(W, H, gl.RGBA32F, gl.RGBA, gl.FLOAT, lin);
      X.p0 = tex(W, H, gl.R32F, gl.RED, gl.FLOAT, !!gl.getExtension("OES_texture_float_linear")); X.p1 = tex(W, H, gl.R32F, gl.RED, gl.FLOAT, !!gl.getExtension("OES_texture_float_linear")); X.div = tex(W, H, ...half(false));
      const P = L.parts, pd = new Float32Array(P * P * 4); for (let i = 0; i < P * P; i++) { for (let d = 0; d < 3; d++) pd[i * 4 + d] = (pad[d][0] + Math.random() * (hi[d] - lo[d])) / h0; pd[i * 4 + 3] = Math.random() * 1.2; }
      X.q0 = tex(P, P, gl.RGBA32F, gl.RGBA, gl.FLOAT, false, pd); X.q1 = tex(P, P, gl.RGBA32F, gl.RGBA, gl.FLOAT, false);
      X.stat = tex(66, 1, gl.RGBA32F, gl.RGBA, gl.FLOAT, false);
      // one step per picture: 1/60 s in slow motion
      G = { N, C, h: h0, dt: SLOW / 60, X, W, H, P, it: L.it, w: 2 / (1 + Math.sin(Math.PI / Math.max(...N))) - 0.06, level };
      info.cells = N[0] * N[1] * N[2]; info.level = level; simT = 0; outlets.clear();
      if (cur) mask();
    }

    /** what is wall, hole, fan, fin: per cell [open neighbours (bits) or 64 = solid, unused, heat part, fan number (+100: an intake)]; and the drag (1/s) along each axis */
    function mask() {
      const { N, h: s, C, W, H } = G, n = N[0] * N[1] * N[2], sol = new Uint8Array(n), drag = new Float32Array(n * 3), dragAll = (i, v) => { drag[i * 3] = drag[i * 3 + 1] = drag[i * 3 + 2] = v; }, part = new Uint8Array(n), fan = new Uint8Array(n), I = (x, y, z) => (z * N[1] + y) * N[0] + x;
      const wall = Math.max(0.8, s * 1.05), th = Math.max(1.3, s * 1.1), P = [0, 0, 0];
      const each = (a, b, f) => { const i0 = a.map((v, d) => Math.max(0, Math.floor((v - org[d]) / s))), i1 = b.map((v, d) => Math.min(N[d] - 1, Math.floor((v - org[d]) / s))); for (let z = i0[2]; z <= i1[2]; z++) for (let y = i0[1]; y <= i1[1]; y++) for (let x = i0[0]; x <= i1[0]; x++) { P[0] = org[0] + (x + 0.5) * s; P[1] = org[1] + (y + 0.5) * s; P[2] = org[2] + (z + 0.5) * s; f(I(x, y, z), P); } };
      const out = (p) => p.some((v, d) => v < lo[d] || v > hi[d]);
      if (walls) each(lo.map((v) => v - wall), hi.map((v) => v + wall), (i, p) => { if (out(p)) sol[i] = 1; });
      const cyl = (c, a, r, t0, f) => each(c.map((v) => v - r - t0), c.map((v) => v + r + t0), (i, p) => { const d = [p[0] - c[0], p[1] - c[1], p[2] - c[2]], t = d[0] * a[0] + d[1] * a[1] + d[2] * a[2], q = Math.sqrt(Math.max(0, d[0] * d[0] + d[1] * d[1] + d[2] * d[2] - t * t)); f(i, t, q, p); });
      // mesh where a fan could stand but none does, and the slot covers at the back
      const taken = new Set(cur.fans.map((f) => f.slot)), axis = (x) => (x === "x" ? [1, 0, 0] : x === "y" ? [0, 1, 0] : [0, 0, 1]);
      opens = [];
      if (walls) for (const q of slots) {
        if (q.extra || q.gpuFan || q.id === "pump" || /^cpu/.test(q.id) || taken.has(q.id)) continue;
        cyl(q.c, axis(q.ax), q.r, 4, (i, t, r, p) => { if (r < q.r && out(p)) { sol[i] = 0; dragAll(i, 900); } });
        opens.push({ slot: q.id, c: q.c, a: q.aIn.map((v) => -v), r: q.r, mesh: true });
      }
      const back = slots.find((q) => q.id === "rear1");
      if (walls && back) { const c = back.c.slice(); c[1] = lo[1] + (hi[1] - lo[1]) * 0.36; cyl(c, axis(back.ax), 5, 4, (i, t, r, p) => { if (r < 5 && out(p)) { sol[i] = 0; dragAll(i, 900); } }); opens.push({ slot: "vent", c, a: back.aIn.map((v) => -v), r: 5, mesh: true }); }
      // the graphics card: fins all through, a solid back plate on the side its fans do not face; the CPU cooler: fins
      const hv = slots.heat;
      for (const q of slots.parts) each(q.lo, q.hi, (i, p) => {
        if (q.solid) { if (!(q.holes || []).some((o) => Math.hypot(...o.c.map((v, d) => (Math.abs(q.hi[d] - q.lo[d]) < 1 ? 0 : p[d] - v))) < o.r)) { sol[i] = 1; part[i] = 0; } return; }
        if (sol[i]) return; part[i] = q.id === "cpu" ? 1 : 2; for (let d = 0; d < 3; d++) drag[i * 3 + d] = q.drag[d];
      });
      cur.fans.slice(0, MAXF).forEach((f, k) => {
        const wallFan = f.kind !== "int";
        cyl(f.c, f.a, f.r + 0.9, wallFan ? 4 : th, (i, t, r, p) => {
          if (wallFan && out(p) && r < f.r) { sol[i] = 0; dragAll(i, 6); }              // the hole in the panel
          if (Math.abs(t) > th) return;
          if (r < f.r * 0.24 && Math.abs(t) < th * 0.8) sol[i] = 1;                      // the hub
          else if (r < f.r) { sol[i] = 0; fan[i] = k + 1 + (f.kind === "in" ? 100 : 0); part[i] = 0; dragAll(i, 0); }
          else if (s < 1.2 && r < f.r + 0.8) sol[i] = 1;                                  // the frame
        });
        if (wallFan) opens.unshift({ slot: f.slot, c: f.c, a: f.a, r: f.r, kind: f.kind, idx: k });
      });
      opens = opens.slice(0, MAXO);
      // the boxes of the fins, in whole cells: half a cell at the edge would weigh too little in the mean speed
      const hb = (k, q) => (hv[k] ? hv[k][q].map((v, d) => (Math.floor((v - org[d]) / s) + (q === "hi" ? 1 : 0)) * s) : [0, 0, 0]); G.hlo = new Float32Array([...hb("cpu", "lo"), ...hb("gpu", "lo")]); G.hhi = new Float32Array([...hb("cpu", "hi"), ...hb("gpu", "hi")]); G.fin = [0, 100, 100];
      // counted last: fans take some of the fins' cells
      G.vol = [0, 0, 0]; for (let i = 0; i < part.length; i++) if (part[i] && !sol[i]) G.vol[part[i]] += s ** 3;
      const D = new Float32Array(W * H * 4), DR = new Float32Array(W * H * 4), nb = [[-1, 0, 0], [1, 0, 0], [0, -1, 0], [0, 1, 0], [0, 0, -1], [0, 0, 1]];
      for (let z = 0; z < N[2]; z++) for (let y = 0; y < N[1]; y++) for (let x = 0; x < N[0]; x++) {
        const i = I(x, y, z), o = (((z / C) | 0) * N[1] + y) * W + (z % C) * N[0] + x; let b = 64;
        if (!sol[i]) { b = 0; for (let k = 0; k < 6; k++) { const X2 = x + nb[k][0], Y2 = y + nb[k][1], Z2 = z + nb[k][2]; if (X2 < 0 || Y2 < 0 || Z2 < 0 || X2 >= N[0] || Y2 >= N[1] || Z2 >= N[2] || !sol[I(X2, Y2, Z2)]) b |= 1 << k; } }
        D[o * 4] = b; for (let d = 0; d < 3; d++) DR[o * 4 + d] = drag[i * 3 + d]; D[o * 4 + 2] = part[i]; D[o * 4 + 3] = fan[i];
      }
      if (G.X.mask) gl.deleteTexture(G.X.mask.t);
      if (G.X.drag) gl.deleteTexture(G.X.drag.t);
      G.X.mask = tex(W, H, gl.RGBA32F, gl.RGBA, gl.FLOAT, false, D); G.X.drag = tex(W, H, gl.RGBA32F, gl.RGBA, gl.FLOAT, false, DR);
      // openings as the shaders want them: places in the grid's own cm; measured in the panel's hole (by the fan, air also curls around its rim)
      G.src = new Float32Array(MAXO * 4); G.srcA = new Float32Array(MAXO * 4);
      opens.forEach((q, i) => { G.src.set([q.c[0] - org[0], q.c[1] - org[1], q.c[2] - org[2], q.r], i * 4); const k = q.a.findIndex((v) => Math.abs(v) > 0.5), top = q.c[k] > (lo[k] + hi[k]) / 2; G.srcA.set([...q.a, walls ? ((top ? hi[k] + G.h * 0.5 : lo[k] - G.h * 0.5) - q.c[k]) * q.a[k] : 0], i * 4); });
      const ins = opens.filter((q) => q.kind === "in"); G.nin = ins.length; G.inS = new Float32Array(MAXO * 4); G.inA = new Float32Array(MAXO * 4);
      ins.forEach((q, i) => { G.inS.set([q.c[0] - org[0], q.c[1] - org[1], q.c[2] - org[2], q.r], i * 4); G.inA.set([...q.a, 0], i * 4); });
      G.blo = lo.map((v, d) => v - org[d]); G.bhi = hi.map((v, d) => v - org[d]);
    }
    /** a fan's pressure curve as numbers: free speed (cm/s) and how hard it pushes towards it (1/s), both from its size and speed */
    function fanU() {
      G.fd = new Float32Array(MAXF * 4); G.fc = new Float32Array(MAXF * 4);
      scene.fans.slice(0, MAXF).forEach((f, k) => {
        // 120 mm at full speed: about 100 m3/h free flow and 18 Pa against a wall; flow follows the speed, pressure its square
        const free = 285 * f.pct, pa = 18 * f.pct * f.pct, th = 2 * Math.max(1.3, G.h * 1.1), push = f.pct > 0.01 ? ((pa / 1.2) * 1e4) / th / free : 0;
        G.fd.set([...f.a, free], k * 4); G.fc.set([f.c[0] - org[0], f.c[1] - org[1], f.c[2] - org[2], push], k * 4);
      });
      const w = (id) => { const x = scene.heat.find((q) => q.id === id); return x ? x.w : 0; };
      info.watts = w("cpu") + w("gpu");
      G.watt = [0, w("cpu"), w("gpu")];
      const over = (id) => { const x = scene.heat.find((q) => q.id === id); return Math.max(15, (x && x.t ? x.t : 70) - scene.ambient); }; G.part = new Float32Array([1, over("cpu"), over("gpu")]); heatU();
    }
    /** warming per second and per cm/s of air among the fins (less the closer the air is to the part's own temperature), so that all of a part's watts end up in the air */
    function heatU() { G.heat = new Float32Array([0, 1, 2].map((i) => (i && G.vol[i] ? G.watt[i] / (RHO_C * G.vol[i] * Math.max(G.fin[i], 3)) : 0))); }

    function advance() {
      const X = G.X, sw = (a, b) => { const t = X[a]; X[a] = X[b]; X[b] = t; };
      gl.disable(gl.BLEND);
      // warmth in shorter steps: air may cross at most half a cell in one
      const top = Math.max(120, ...scene.fans.map((f) => 285 * f.pct * 1.4)), nt = Math.max(1, Math.ceil((G.dt * top) / G.h / 0.5));
      for (let i = 0; i < nt; i++) { pass("heat", X.t1, { vel: X.v0, T: X.t0, mask: X.mask, heat: G.heat, part: G.part, smoke, dt: G.dt / nt }); sw("t0", "t1"); }
      pass("advV", X.v1, { vel: X.v0 }); pass("corV", X.v2, { vel: X.v0, hat: X.v1 });
      pass("force", X.v1, { vel: X.v2, mask: X.mask, drag: X.drag, T: X.t0, fd: G.fd, fc: G.fc, up: [0, 1, 0] });
      pass("div", X.div, { vel: X.v1 });
      for (let i = 0; i < G.it * 2; i++) { pass("sor", X.p1, { P: X.p0, D: X.div, mask: X.mask, par: i & 1, w: G.w }); sw("p0", "p1"); }
      pass("grad", X.v0, { vel: X.v1, P: X.p0, mask: X.mask });
      pass("part", X.q1, { vel: X.v0, mask: X.mask, pos: X.q0, seed: (seed = (seed + 0.61803) % 1), src: G.inS, srcA: G.inA, nsrc: G.nin, blo: G.blo, bhi: G.bhi }); sw("q0", "q1");
      simT += G.dt; if (smoke) smoke = Math.max(0, smoke - G.dt * 2.2);
    }

    /** numbers for the page, read back without waiting for the card */
    function stats() {
      if (statSync) {
        const s = gl.clientWaitSync(statSync, 0, 0); if (s !== gl.ALREADY_SIGNALED && s !== gl.CONDITION_SATISFIED) return;
        gl.deleteSync(statSync); statSync = null;
        const d = new Float32Array(264); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, statBuf); gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, d); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        digest(d);
      }
      if (!statBuf) { statBuf = gl.createBuffer(); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, statBuf); gl.bufferData(gl.PIXEL_PACK_BUFFER, 1056, gl.STREAM_READ); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null); }
      pass("stat", G.X.stat, { vel: G.X.v0, T: G.X.t0, mask: G.X.mask, src: G.src, srcA: G.srcA, blo: G.blo, bhi: G.bhi, hlo: G.hlo, hhi: G.hhi, part: G.part });
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, statBuf); gl.readPixels(0, 0, 66, 1, gl.RGBA, gl.FLOAT, 0); gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
      statSync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush();
    }
    function digest(d) {
      const ease = (k, v) => { info[k] = simT < 0.3 || !isFinite(info[k]) ? v : info[k] + (v - info[k]) * 0.12; };
      let qi = 0, qo = 0, lk = 0, ht = 0;
      opens.forEach((q, i) => {
        const f = d[i * 4], e = d[i * 4 + 1], outw = q.kind === "in" ? -f : f, eo = q.kind === "in" ? -e : e;     // positive = out of the case
        ht += eo * RHO_C;
        if (outw > 0) { qo += outw; if (q.mesh) lk += outw; } else { qi -= outw; if (q.mesh) lk -= outw; }
        if (q.kind === "out" && f > 1) { const m = outlets.get(q.idx) || { t: scene.ambient, n: 0 }; m.t += (scene.ambient + e / f - m.t) * 0.15; m.n = simT > 0.5 ? 99 : 0; outlets.set(q.idx, m); }
      });
      for (const i of [1, 2]) if (d[(63 + i) * 4 + 1] > 4) G.fin[i] += (d[(63 + i) * 4] - G.fin[i]) * 0.2;
      heatU();
      let s = [0, 0, 0, 0]; for (let i = 32; i < 64; i++) for (let k = 0; k < 4; k++) s[k] += d[i * 4 + k];
      const m3h = 3600 / 1e6, vol = (hi[0] - lo[0]) * (hi[1] - lo[1]) * (hi[2] - lo[2]);
      ease("inflow", qi * m3h); ease("outflow", qo * m3h); ease("leak", lk * m3h); ease("carried", ht); ease("air", s[3] ? s[1] / s[3] : 0); ease("still", s[3] ? s[2] / s[3] : 0);
      info.exchange = qi > 100 ? vol / ((info.inflow / m3h) || 1) : 0; info.simT = simT;
    }

    const api = {
      gpu: true, canvas: cv, outlets, info, scene: null, get n() { return G ? G.P * G.P : 0; }, limit() {}, want: 0,
      set(s) {
        scene = s; const key = s.fans.map((f) => f.slot + f.kind).join("|");
        if (!cur || cur.key !== key) { cur = { key, fans: s.fans }; const other = room(s.fans); if (G) { if (other) build(G.level); else mask(); } } else cur.fans = s.fans;
        if (!G) { const q = quality === "auto" ? bench() : quality; if (!G || G.level !== q) build(q); }
        fanU();
      },
      /** another level of detail; the air starts from rest */
      quality(q) { quality = q; const l = q === "auto" ? bench() : q; if (!G || G.level !== l) build(l); if (cur) fanU(); },
      puff() { smoke = 1; },
      /** false when the card has not finished the last picture yet (nothing is queued up) */
      ready() {
        if (!lastFence) return true;
        const s = gl.clientWaitSync(lastFence, 0, 0); if (s !== gl.ALREADY_SIGNALED && s !== gl.CONDITION_SATISFIED) return false;
        gl.deleteSync(lastFence); lastFence = null; return true;
      },
      step() { if (!G || !G.X.mask || gl.isContextLost()) return; advance(); stats(); },
      /** cam: { flat, c, f, r, u, sx, sy } (sx, sy: a cm at distance 1 in clip units), view: "air" | "heat" | "speed" | "pressure", at: 0..1 slice place */
      render(cam, w, hh, view, at) {
        if (!G || gl.isContextLost()) return;
        if (cv.width !== w || cv.height !== hh) { cv.width = w; cv.height = hh; }
        const U = { cc: cam.c, cf: cam.f, cr: cam.r, cu: cam.u, cp: [cam.sx, cam.sy, 0, 0], flat2: cam.flat ? 1 : 0, blo: G.blo, bhi: G.bhi, span: 16 }, X = G.X;
        // the glowing volume at half size
        const vw = Math.max(2, w >> 1), vh = Math.max(2, hh >> 1), sliced = view === "speed" || view === "pressure";
        if (!sliced) {
          if (!volT || volT.w !== vw || volT.h !== vh) { if (volT) gl.deleteTexture(volT.t); volT = tex(vw, vh, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, true); }
          gl.disable(gl.BLEND); pass("vol", volT, { ...U, T: X.t0, mask: X.mask, res: [vw, vh], heatA: view === "heat" ? 5 : 1.1, smokeA: 3 });
        }
        gl.bindFramebuffer(gl.FRAMEBUFFER, null); gl.viewport(0, 0, w, hh); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); gl.enable(gl.BLEND);
        if (sliced) {
          // across the thin way of the case in 3D (seen from the side panel), facing the eye in the flat views
          const sz = hi.map((v, i) => v - lo[i]), d = cam.flat ? cam.f.findIndex((v) => Math.abs(v) > 0.5) : sz[0] < sz[2] ? 0 : 2, a = (d + 1) % 3, b = (d + 2) % 3, m = 6;
          const s0 = [0, 0, 0], su = [0, 0, 0], sv = [0, 0, 0]; s0[d] = lo[d] + sz[d] * (0.02 + 0.96 * at); s0[a] = lo[a] - m; s0[b] = lo[b] - m; su[a] = sz[a] + 2 * m; sv[b] = sz[b] + 2 * m;
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
          use(progs.slice, { ...U, s0, su, sv, vel: X.v0, P: X.p0, T: X.t0, mask: X.mask, what: view === "speed" ? 0 : 1, pscale: (1.2e-4 / G.dt) / 12 });   // full colour = 12 Pa
          gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        } else { gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); use(progs.copy, { T: volT }); gl.uniform1i(progs.copy.u.T[0], 0); drawCopy(w, hh); }
        if (view !== "heat") {
          // a small picture has the same trails on fewer pixels: dimmer, or they burn out
          const mid = lo.map((v, i) => (v + hi[i]) / 2 - cam.c[i]), far = cam.flat ? 1 : Math.max(1, mid[0] * cam.f[0] + mid[1] * cam.f[1] + mid[2] * cam.f[2]), tall = ((hi[1] - lo[1]) * cam.sy * hh) / 2 / far;
          gl.blendFunc(gl.ONE, gl.ONE);
          use(progs.line, { ...U, pos: X.q0, vel: X.v0, T: X.t0, PW: G.P, tail: 0.016, amp: (sliced ? 0.22 : 0.7) * Math.min(1, tall / 480) * Math.min(1, Math.sqrt(26000 / (G.P * G.P))) });
          gl.drawArrays(gl.LINES, 0, G.P * G.P * 2);
        }
        if (!lastFence) { lastFence = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0); gl.flush(); }
      },
      /** the raw sums of the last read back, for checks */
      opens: () => opens.map((q) => ({ slot: q.slot, kind: q.kind || "mesh" })),
      debug: () => ({ fin: G.fin, vol: G.vol, heat: [...G.heat], N: G.N, C: G.C, W: G.W, H: G.H, dt: G.dt, hlo: [...G.hlo], hhi: [...G.hhi] }),
      /** joules above the room in the air, and watts going in now; reads the whole grid back, for checks only */
      energy() {
        const rd = (t) => { const d = new Float32Array(G.W * G.H * 4); gl.bindFramebuffer(gl.FRAMEBUFFER, fbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.t, 0); gl.readPixels(0, 0, G.W, G.H, gl.RGBA, gl.FLOAT, d); return d; };
        const t = rd(G.X.t0), m = rd(G.X.mask), v = rd(G.X.v0), N = G.N, vol = RHO_C * G.h ** 3; let e = 0, max = 0; const mean = [0, 0, 0], num = [0, 0, 0];
        const at = (x, y, z) => ((((z / G.C) | 0) * N[1] + y) * G.W + (z % G.C) * N[0] + x) * 4;
        for (let z = 0; z < N[2] - 1; z++) for (let y = 0; y < N[1] - 1; y++) for (let x = 0; x < N[0] - 1; x++) {
          const i = at(x, y, z); if (m[i] > 63) continue; e += t[i]; max = Math.max(max, t[i]);
          if (m[i + 2] > 0.5) { num[m[i + 2]]++; mean[m[i + 2]] += (Math.hypot(v[i] + v[at(x + 1, y, z)], v[i + 1] + v[at(x, y + 1, z) + 1], v[i + 2] + v[at(x, y, z + 1) + 2]) / 2 + 2) * Math.max(0, 1 - t[i] / G.part[m[i + 2]]); }
        }
        return { J: e * vol, W: (mean[1] * G.heat[1] + mean[2] * G.heat[2]) * vol, max, mean: mean.map((v, i) => v / (num[i] || 1)), num };
      },
      /** the whole grid as it is now: speeds, warmth and smoke, mask; for checks only */
      field() {
        const rd = (t) => { const d = new Float32Array(G.W * G.H * 4); gl.bindFramebuffer(gl.FRAMEBUFFER, fbo); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, t.t, 0); gl.readPixels(0, 0, G.W, G.H, gl.RGBA, gl.FLOAT, d); return d; };
        return { v: rd(G.X.v0), t: rd(G.X.t0), m: rd(G.X.mask), N: G.N, C: G.C, W: G.W, h: G.h, org };
      },
      lost: () => gl.isContextLost(),
      destroy() { const e = gl.getExtension("WEBGL_lose_context"); if (e) e.loseContext(); G = null; },
    };
    // the half-size picture stretched over the canvas
    const blit = prog("#version 300 es\nout vec2 uv;void main(){vec2 p=vec2((gl_VertexID<<1)&2,gl_VertexID&2);uv=p;gl_Position=vec4(p*2.-1.,0,1);}", "#version 300 es\nprecision highp float;in vec2 uv;uniform sampler2D T;out vec4 o;void main(){o=texture(T,uv);}", "blit");
    function drawCopy() { gl.useProgram(blit.p); gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, volT.t); gl.uniform1i(blit.u.T[0], 0); gl.drawArrays(gl.TRIANGLES, 0, 3); }

    /** a few steps on the medium grid tell which level keeps a picture under about 7 ms */
    function bench() {
      build("medium"); if (!cur) return "medium"; fanU();
      const px = new Float32Array(4), wait = () => { pass("stat", G.X.stat, { vel: G.X.v0, T: G.X.t0, mask: G.X.mask, src: G.src, srcA: G.srcA, blo: G.blo, bhi: G.bhi, hlo: G.hlo, hhi: G.hhi, part: G.part }); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.FLOAT, px); };
      advance(); wait(); const t0 = performance.now(); for (let i = 0; i < 6; i++) advance(); wait();
      const ms = (performance.now() - t0) / 6; info.ms = ms; info.slow = ms > 45;     // even the coarse grid would stutter: the stage takes the light estimate
      const cost = (l) => ms * Math.pow(LEVELS.medium.h / LEVELS[l].h, 3) * ((LEVELS[l].it + 6) / (LEVELS.medium.it + 6));
      return cost("ultra") < 7 ? "ultra" : cost("high") < 7 ? "high" : ms < 9 ? "medium" : "low";
    }
    return api;
  }

  App.FansCFD = { supported, create, LEVELS: Object.keys(LEVELS), SLOW };
})();
