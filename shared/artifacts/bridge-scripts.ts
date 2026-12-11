import { insertAtHeadStart } from "./html";

export const ARTIFACT_KEY_EVENT = "deus:artifact-key";
export const ARTIFACT_THEME_EVENT = "deus:artifact-theme";
export const ARTIFACT_ANNOTATION_REQUEST = "deus:artifact-annotation-request";
export const ARTIFACT_ANNOTATION_REPLY = "deus:artifact-annotation";
export const ARTIFACT_ERROR_EVENT = "deus:artifact-error";
export const ARTIFACT_READY_EVENT = "deus:artifact-ready";

/** A page reports at most this many distinct errors, each at most this long. */
export const MAX_ARTIFACT_PAGE_ERRORS = 20;
export const MAX_ARTIFACT_PAGE_ERROR_CHARS = 500;

const MAX_SNAPSHOT_ELEMENTS = 20_000;
const MAX_DESCRIBE_ELEMENTS = 1_000;
const MAX_RESOLVE_SELECTORS = 10_000;
const MAX_TEXT_CHARS = 80;
const MAX_LABEL_CHARS = 200;
const MAX_OUTER_HTML_CHARS = 400;
const RESOLVE_DEADLINE_MS = 1_500;
const RESOLVE_RETRY_MS = 100;

/**
 * Reports the page's failures to Deus, one line each: uncaught errors, rejected
 * promises nobody handled, a script or stylesheet that didn't load (a failed
 * module import included), and what the sandbox's CSP blocked. A `<script>` or
 * `<link>` stylesheet the CSP blocks is reported once, by its error event, as
 * failing to load. The CSP's event reaches the document, never the element, so
 * a stylesheet's link is found by its URL; an `@import` in a `<style>` has no
 * link, so its block is reported. First in `<head>`, so it hears the page's own
 * scripts fail.
 */
const ERROR_BRIDGE_SCRIPT = `<script>(function(){
var seen={},count=0;
function report(m){
  m=String(m).slice(0,${MAX_ARTIFACT_PAGE_ERROR_CHARS});
  if(seen[m]||count>=${MAX_ARTIFACT_PAGE_ERRORS})return;
  seen[m]=1;count++;
  parent.postMessage({type:${JSON.stringify(ARTIFACT_ERROR_EVENT)},message:m},"*");
}
addEventListener("error",function(e){
  var t=e.target;
  if(t&&t!==window){
    var url=t.tagName==="SCRIPT"?t.src:t.tagName==="LINK"&&/stylesheet/i.test(t.rel)?t.href:null;
    if(url!==null)report(url?"Couldn't load "+url:"A script couldn't load one of its imports.");
    return;
  }
  report((e.message||"Script error")+(/^https?:/.test(e.filename||"")?" ("+e.filename+")":""));
},true);
addEventListener("unhandledrejection",function(e){
  var r=e.reason;
  report("Uncaught (in promise) "+(r&&r.message?(r.name?r.name+": ":"")+r.message:String(r)));
});
document.addEventListener("securitypolicyviolation",function(e){
  var d=e.effectiveDirective,u=e.blockedURI;
  if(/^script-src/.test(d))return;
  if(/^style-src/.test(d)&&[].some.call(document.getElementsByTagName("link"),function(l){
    return /stylesheet/i.test(l.rel)&&l.href.split("#")[0]===u;
  }))return;
  report("Blocked by the sandbox ("+d+"): "+(u||"inline"));
});
})();</script>`;

/**
 * Forwards keydown events (Escape, `c`, Cmd+Shift+C, etc.) out of the sandboxed
 * artifact iframe when the user is not typing inside a form control.
 */
const KEYBOARD_BRIDGE_SCRIPT = `<script>(function(){
addEventListener("keydown",function(e){
  if(e.key!=="Escape"&&e.composedPath().some(function(n){
    return n instanceof Element&&(n.isContentEditable||/^(INPUT|TEXTAREA|SELECT)$/.test(n.tagName));
  }))return;
  parent.postMessage({
    type:${JSON.stringify(ARTIFACT_KEY_EVENT)},
    key:e.key,
    code:e.code,
    shiftKey:e.shiftKey,
    metaKey:e.metaKey,
    ctrlKey:e.ctrlKey,
    altKey:e.altKey,
    repeat:e.repeat
  },"*");
},true);
})();</script>`;

/**
 * Live theme update listener for interactive artifacts so dark/light switches
 * update variables instantaneously without reloading the iframe.
 */
const LIVE_THEME_BRIDGE_SCRIPT = `<script>(function(){
addEventListener("message",function(e){
  if(e.source!==window.parent)return;
  var d=e&&e.data;
  if(!d||d.type!==${JSON.stringify(ARTIFACT_THEME_EVENT)})return;
  var r=document.documentElement;
  if(d.colorScheme==="dark"||d.colorScheme==="light"){
    r.setAttribute("data-theme",d.colorScheme);
    r.style.colorScheme=d.colorScheme;
  }
  if(Array.isArray(d.variables)){
    for(var i=0;i<d.variables.length;i++){
      var item=d.variables[i];
      if(item&&typeof item.name==="string"&&typeof item.value==="string"){
        r.style.setProperty("--"+item.name,item.value);
      }
    }
  }
});
})();</script>`;

/**
 * Conductor-inspired DOM geometry, stacking-context paint order, clip-rect, and
 * live position observer injected only into interactive in-app previews (never
 * included in a downloaded `.html`).
 */
const ANNOTATION_INSPECTOR_SCRIPT = `<script>(function(){
var host=parent,ids=new WeakMap(),elements=new Map(),nextId=1,observed=new Map(),watcher=null,frame=0;
var LAYOUT_EVENTS=["scroll","transitionend","transitioncancel","animationend","animationcancel"];
var styles=new Map();
var UNCLIPPED={left:-Infinity,top:-Infinity,right:Infinity,bottom:Infinity};
var PAGE_CLIPS={flow:UNCLIPPED,absolute:UNCLIPPED,fixed:UNCLIPPED};
function idOf(el){var id=ids.get(el);if(id===undefined){id=nextId++;ids.set(el,id);}elements.set(id,new WeakRef(el));return id;}
function byId(id){var ref=elements.get(id),el=ref&&ref.deref();return el&&el.isConnected?el:null;}
function bounds(el){var r=el.getBoundingClientRect();return{x:r.left,y:r.top,width:r.width,height:r.height};}
function viewport(){return{width:innerWidth,height:innerHeight,scrollX:scrollX,scrollY:scrollY};}
function label(v){return typeof v==="string"&&v!==""?v.slice(0,${MAX_LABEL_CHARS}):undefined;}
function textWithin(root){
  var text=new Map(),walker=document.createTreeWalker(root,NodeFilter.SHOW_TEXT),node;
  while((node=walker.nextNode())){
    var owner=node.parentElement;
    if(!owner||/^(SCRIPT|STYLE|NOSCRIPT)$/.test(owner.tagName))continue;
    var val=node.nodeValue.replace(/\\s+/g," ").trim();
    if(val==="")continue;
    for(var el=owner;el;el=el===root?null:el.parentElement){
      var cur=text.get(el)||"";
      if(cur.length<${MAX_TEXT_CHARS})text.set(el,(cur===""?val:cur+" "+val).slice(0,${MAX_TEXT_CHARS}));
    }
  }
  return text;
}
function target(el,id,box,shown,text,order,parentId){
  var t={id:id,tag:el.localName.slice(0,128),text:text.get(el)||"",bounds:box,visibleBounds:shown,paintOrder:order};
  var role=label(el.getAttribute("role"));
  var name=label(el.getAttribute("aria-label"))||label(el.getAttribute("alt"))||label(el.getAttribute("title"));
  if(parentId!==undefined)t.parentId=parentId;
  if(role)t.role=role;
  if(name)t.name=name;
  return t;
}
function styleOf(el){var s=styles.get(el);if(!s){s=getComputedStyle(el);styles.set(el,s);}return s;}
function isSet(v){return!!v&&!/^(none|normal|auto)$/.test(v);}
function isPositioned(s){return/^(relative|absolute|fixed|sticky)$/.test(s.position);}
function inViewport(box){return box.width>0&&box.height>0&&box.x<innerWidth&&box.y<innerHeight&&box.x+box.width>0&&box.y+box.height>0;}
function clips(ov){return/^(hidden|clip|scroll|auto)$/.test(ov);}
function paintContained(s){return/paint|strict|content/.test(s.contain);}
function clipsOwnContent(el,s){
  if(el===document.documentElement||s.display==="inline")return false;
  if(el!==document.body)return true;
  var root=styleOf(document.documentElement);
  return clips(root.overflowX)||clips(root.overflowY);
}
function contentClip(el,s,clip){
  var x=paintContained(s)||clips(s.overflowX),y=paintContained(s)||clips(s.overflowY);
  if(!(x||y)||!clipsOwnContent(el,s))return clip;
  var r=el.getBoundingClientRect();
  return{left:x?Math.max(clip.left,r.left):clip.left,top:y?Math.max(clip.top,r.top):clip.top,right:x?Math.min(clip.right,r.right):clip.right,bottom:y?Math.min(clip.bottom,r.bottom):clip.bottom};
}
function clipsOf(el,cache){
  var known=cache.get(el);if(known)return known;
  var s=styleOf(el),outer=el.parentElement?clipsOf(el.parentElement,cache):PAGE_CLIPS;
  var own=s.position==="fixed"?outer.fixed:s.position==="absolute"?outer.absolute:outer.flow;
  var inner=contentClip(el,s,own);
  var holdsFixed=isSet(s.transform)||isSet(s.filter)||isSet(s.perspective)||/paint|layout|strict|content/.test(s.contain);
  var res={own:own,flow:inner,absolute:holdsFixed||isPositioned(s)?inner:outer.absolute,fixed:holdsFixed?inner:outer.fixed};
  cache.set(el,res);return res;
}
function clippedBounds(el,box,cache){
  var clip=clipsOf(el,cache).own;
  var left=Math.max(box.x,clip.left),top=Math.max(box.y,clip.top);
  return{x:left,y:top,width:Math.max(0,Math.min(box.x+box.width,clip.right)-left),height:Math.max(0,Math.min(box.y+box.height,clip.bottom)-top)};
}
function isHidden(s){return s.pointerEvents==="none"||s.visibility==="hidden"||s.visibility==="collapse"||s.opacity==="0";}
function layerOf(el,layers,order){
  if(layers.has(el))return layers.get(el);
  var s=styleOf(el),p=el.parentElement,positioned=isPositioned(s);
  var z=isSet(s.zIndex)&&(positioned||p&&/flex|grid/.test(styleOf(p).display))?parseInt(s.zIndex,10):null;
  var context=z!==null||/^(fixed|sticky)$/.test(s.position)||parseFloat(s.opacity)<1||isSet(s.transform)||isSet(s.filter)||isSet(s.backdropFilter)||isSet(s.perspective)||isSet(s.clipPath)||isSet(s.mask)||isSet(s.mixBlendMode)||isSet(s.isolation)||/paint|layout|strict|content/.test(s.contain);
  var layer=null;
  if(positioned||context){
    var outer=[];
    for(var a=p;a;a=a.parentElement){var l=layerOf(a,layers,order);if(l&&l.context){outer=l.key;break;}}
    layer={context:context,key:outer.concat([[!z?2:z<0?0:3,z||0,order.get(el)]])};
  }
  layers.set(el,layer);return layer;
}
function paintKey(el,index,layers,order){
  for(var a=el;a;a=a.parentElement){var l=layerOf(a,layers,order);if(l)return a===el?l.key:l.key.concat([[1,0,index]]);}
  return[[1,0,index]];
}
function compareKeys(a,b){
  for(var i=0;i<a.length&&i<b.length;i++)for(var j=0;j<3;j++)if(a[i][j]!==b[i][j])return a[i][j]-b[i][j];
  return a.length-b.length;
}
function snapshot(){
  var text=textWithin(document.documentElement),included=new Map(),layers=new Map(),clipCache=new Map(),order=new Map(),list=[],keys=[];
  var all=document.querySelectorAll("*");
  for(var i=0;i<all.length&&list.length<${MAX_SNAPSHOT_ELEMENTS};i++){
    var el=all[i],box=bounds(el);order.set(el,i);
    if(!inViewport(box)||isHidden(styleOf(el)))continue;
    var shown=clippedBounds(el,box,clipCache);
    if(!inViewport(shown))continue;
    var parentId=undefined;
    for(var p=el.parentElement;p;p=p.parentElement){if(included.has(p)){parentId=included.get(p);break;}}
    var id=idOf(el);included.set(el,id);keys.push(paintKey(el,i,layers,order));list.push(target(el,id,box,shown,text,0,parentId));
  }
  list.map(function(_,k){return k;}).sort(function(a,b){return compareKeys(keys[a],keys[b]);}).forEach(function(k,rank){list[k].paintOrder=rank;});
  styles.clear();
  return{kind:"snapshot",viewport:viewport(),elements:list};
}
function selectorOf(el){
  var parts=[];
  while(el&&el!==document.documentElement){
    if(el.id){parts.unshift("#"+CSS.escape(el.id));break;}
    var index=1,sib=el;
    while((sib=sib.previousElementSibling))if(sib.localName===el.localName)index++;
    parts.unshift(CSS.escape(el.localName)+":nth-of-type("+index+")");
    el=el.parentElement;
  }
  return parts.length===0?":root":parts.join(" > ");
}
function details(id){var el=byId(id);return el?{id:id,selector:selectorOf(el),html:el.outerHTML.slice(0,${MAX_OUTER_HTML_CHARS})}:null;}
function find(sel){try{return document.querySelector(sel);}catch(e){return null;}}
function match(el){if(!el)return{};var box=bounds(el);return{element:target(el,idOf(el),box,clippedBounds(el,box,new Map()),textWithin(el),0)};}
function resolve(requestId,selectors){
  var deadline=Date.now()+${RESOLVE_DEADLINE_MS};
  (function attempt(){
    var found=selectors.map(find);
    if(found.every(Boolean)||Date.now()>=deadline){
      reply(requestId,{kind:"resolve",matches:found.map(match)});
      styles.clear();
    }else setTimeout(attempt,${RESOLVE_RETRY_MS});
  })();
}
function positions(requestId,list){
  var placed=[],clipCache=new Map();
  list.forEach(function(id){
    var el=byId(id);if(!el)return;
    var box=bounds(el),shown=clippedBounds(el,box,clipCache);
    if(shown.width>0&&shown.height>0)placed.push({id:id,bounds:box,visibleBounds:shown});
  });
  styles.clear();
  reply(requestId,{kind:"positions",viewport:viewport(),elements:placed});
}
function refresh(){frame=0;observed.forEach(function(list,requestId){positions(requestId,list);});}
function schedule(){if(!frame)frame=requestAnimationFrame(refresh);}
function watch(){
  if(watcher)return;
  watcher=new MutationObserver(schedule);
  watcher.observe(document.documentElement,{subtree:true,childList:true,attributes:true,characterData:true});
  LAYOUT_EVENTS.forEach(function(t){addEventListener(t,schedule,true);});
  addEventListener("resize",schedule);
}
function unwatch(){
  if(!watcher||observed.size>0)return;
  watcher.disconnect();watcher=null;
  LAYOUT_EVENTS.forEach(function(t){removeEventListener(t,schedule,true);});
  removeEventListener("resize",schedule);
}
function scrollToTarget(t){
  var el=t&&typeof t.elementId==="number"?byId(t.elementId):null;
  var p=t&&t.pagePoint;
  if(el)el.scrollIntoView({block:"center",inline:"center",behavior:"instant"});
  else if(p&&typeof p.x==="number"&&typeof p.y==="number")scrollTo({left:p.x-innerWidth/2,top:p.y-innerHeight/2,behavior:"instant"});
}
function reply(requestId,body){body.type=${JSON.stringify(ARTIFACT_ANNOTATION_REPLY)};body.requestId=requestId;host.postMessage(body,"*");}
function numbers(v,max){return Array.isArray(v)?v.filter(function(n){return typeof n==="number";}).slice(0,max):[];}
function strings(v){return Array.isArray(v)?v.filter(function(s){return typeof s==="string";}).slice(0,${MAX_RESOLVE_SELECTORS}):[];}
addEventListener("message",function(e){
  var d=e.data;
  if(e.source!==host||!d||d.type!==${JSON.stringify(ARTIFACT_ANNOTATION_REQUEST)}||typeof d.requestId!=="number")return;
  if(d.kind==="snapshot")reply(d.requestId,snapshot());
  else if(d.kind==="describe")reply(d.requestId,{kind:"describe",elements:numbers(d.elementIds,${MAX_DESCRIBE_ELEMENTS}).map(details).filter(Boolean)});
  else if(d.kind==="resolve")resolve(d.requestId,strings(d.selectors));
  else if(d.kind==="observe"){observed.set(d.requestId,numbers(d.elementIds,${MAX_SNAPSHOT_ELEMENTS}));watch();positions(d.requestId,observed.get(d.requestId));}
  else if(d.kind==="unobserve"){observed.delete(d.requestId);unwatch();}
  else if(d.kind==="scrollTo"){scrollToTarget(d.target);reply(d.requestId,{kind:"scrolled"});}
});
})();</script>`;

/** Signals to Deus that the actual `/page` document (not the redirect stub) has booted. */
const READY_BRIDGE_SCRIPT = `<script>(function(){try{parent.postMessage({type:${JSON.stringify(ARTIFACT_READY_EVENT)}},"*");}catch{}})();</script>`;

/**
 * Adds in-app bridges (error reports, ready signal, live theme updates, keyboard forwarding, DOM
 * annotation inspector) to an artifact document. Never added to downloaded HTML.
 */
export function withArtifactPreviewBridges(
  html: string,
  options?: { interactive?: boolean }
): string {
  const interactive = options?.interactive !== false;
  if (!interactive) {
    return insertAtHeadStart({
      html,
      snippet: ERROR_BRIDGE_SCRIPT + READY_BRIDGE_SCRIPT + LIVE_THEME_BRIDGE_SCRIPT,
    });
  }
  return insertAtHeadStart({
    html,
    snippet:
      ERROR_BRIDGE_SCRIPT +
      READY_BRIDGE_SCRIPT +
      ANNOTATION_INSPECTOR_SCRIPT +
      KEYBOARD_BRIDGE_SCRIPT +
      LIVE_THEME_BRIDGE_SCRIPT,
  });
}
