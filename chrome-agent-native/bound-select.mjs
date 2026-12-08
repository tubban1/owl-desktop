// A self-contained isolated-world adapter for explicitly linked ARIA listboxes.
// No generic DOM click, fuzzy text search, automatic form submission or retries
// after mutation. The executor uses the existing trusted cursor for both clicks.
export function boundSelectStep(mode,uid,expected,origin,token=null){
  if(location.origin!==origin||!/^owl-agent-\d{1,3}$/.test(uid)||
     typeof expected!=="string"||!expected.trim()||expected.length>240)
    return {error:"SELECT_ARGUMENT_INVALID"};
  const registry=globalThis[Symbol.for("owl.native.cursor.identity")];
  const opener=registry?.observed?.get(uid);
  const normalize=s=>String(s||"").trim().replace(/\s+/g," ");
  const forbidden=/password|secret|passkey|otp|token|credential|pay|checkout|delete|remove|security|consent|agree|privacy|terms|authoriz|approve|permission|submit|publish|send|授权|同意|隐私|权限|支付|提交|删除|发布|发送/i;
  const label=el=>[el.getAttribute("aria-label"),el.getAttribute("title"),
    el.getAttribute("name"),el.getAttribute("placeholder"),el.textContent]
    .filter(Boolean).join(" ").slice(0,500);
  const clear=intent=>{
    if(!intent)return;
    const opt=intent.option;
    if(opt&&registry.observed.get("owl-agent-999")===opt){
      if(opt.getAttribute("data-owl-agent-control")==="owl-agent-999"){
        if(intent.oldUid)opt.setAttribute("data-owl-agent-control",intent.oldUid);
        else opt.removeAttribute("data-owl-agent-control");
      }
      registry.observed.delete("owl-agent-999");
      registry.observedLabels?.delete("owl-agent-999");
    }
    if(registry.selectIntent===intent)registry.selectIntent=null;
  };
  let intent=registry?.selectIntent;
  if(mode==="cleanup"){
    if(intent&&intent.token===token)clear(intent);
    return {cleaned:true};
  }
  if(!opener?.isConnected||opener.getAttribute("data-owl-agent-control")!==uid)
    return {error:"AGENT_SNAPSHOT_STALE"};
  if(mode==="begin"){
    if(intent)clear(intent);
    const role=opener.getAttribute("role");
    const tag=opener.tagName.toLowerCase(),type=(opener.getAttribute("type")||"").toLowerCase();
    const listId=opener.getAttribute("aria-controls")||opener.getAttribute("aria-owns")||"";
    if(!/^[^\s]{1,128}$/.test(listId)||
       !(role==="combobox"||opener.getAttribute("aria-haspopup")==="listbox")||
       !((tag==="button"&&type==="button")||["div","span"].includes(tag)||
         (tag==="input"&&type==="text"&&opener.readOnly))||
       opener.disabled||opener.closest("[inert],[aria-disabled=true]")||
       forbidden.test(label(opener)+" "+expected))
      return {error:"SELECT_CUSTOM_TARGET_NOT_APPROVED"};
    token=globalThis.crypto.randomUUID();
    intent={token,opener,listId,expected,href:location.href,createdAt:Date.now()};
    registry.selectIntent=intent;
  }else if(!intent||intent.token!==token||intent.opener!==opener||
           intent.expected!==expected||intent.href!==location.href||
           intent.createdAt+10000<Date.now()){
    return {error:"SELECT_TARGET_IDENTITY_CHANGED"};
  }
  const roots=[opener.getRootNode(),document];
  let box;
  for(const root of roots){
    const found=root.getElementById?.(intent.listId);
    if(found){if(box&&box!==found)return {error:"SELECT_LISTBOX_AMBIGUOUS"};box=found;}
  }
  if(box&&box.getAttribute("role")!=="listbox")return {error:"SELECT_LISTBOX_NOT_APPROVED"};
  const visible=el=>{
    const r=el.getBoundingClientRect(),s=getComputedStyle(el);
    return r.width>0&&r.height>0&&s.visibility!=="hidden"&&s.display!=="none"&&
      !el.closest("[hidden],[inert],[aria-hidden=true]");
  };
  const choices=box?Array.from(box.querySelectorAll('[role="option"]'))
    .filter(el=>el.closest('[role="listbox"]')===box&&
      normalize(el.getAttribute("aria-label")||el.textContent)===normalize(expected)):[];
  if(mode==="finish"){
    const exactSelected=choices.length===1&&choices[0].getAttribute("aria-selected")==="true";
    const openerValue=[opener.value,opener.getAttribute("aria-valuetext"),opener.textContent]
      .some(value=>normalize(value)===normalize(expected));
    clear(intent);
    return {selected:exactSelected||openerValue,domVerified:exactSelected||openerValue,
      dispatched:true,websitePersisted:false};
  }
  if(mode==="begin"&&(!box||!visible(box)||opener.getAttribute("aria-expanded")==="false"))
    return {needsOpen:true,token};
  if(!box||!visible(box)||choices.length===0)return {waiting:true,token};
  if(choices.length!==1)return {error:"SELECT_OPTION_NOT_UNIQUE_OR_AVAILABLE",token};
  const option=choices[0];
  if(option.disabled||option.closest("[inert],[aria-disabled=true]")||
     !visible(option)||forbidden.test(label(option)))return {error:"SELECT_OPTION_NOT_APPROVED",token};
  if(option.getAttribute("aria-selected")==="true"){
    clear(intent);return {selected:true,domVerified:true,alreadySelected:true,websitePersisted:false};
  }
  if(intent.option&&intent.option!==option)return {error:"SELECT_TARGET_IDENTITY_CHANGED",token};
  if(!intent.option){
    intent.option=option;intent.oldUid=option.getAttribute("data-owl-agent-control");
    option.setAttribute("data-owl-agent-control","owl-agent-999");
    registry.observed.set("owl-agent-999",option);
    registry.observedLabels?.set("owl-agent-999",label(option));
  }
  return {ready:true,optionUid:"owl-agent-999",token};
}
