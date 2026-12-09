// Every Native Messaging command must settle before the native host's 22s
// response deadline. A stalled Chromium API must never block the serial queue.
export async function withNativeCommandDeadline(run,timeoutMs=16_000){
  if(typeof run!=="function"||!Number.isSafeInteger(timeoutMs)||timeoutMs<1)
    throw Error("NATIVE_COMMAND_WATCHDOG_ARGUMENT_INVALID");
  let timer;
  const deadline=new Promise((_,reject)=>{
    timer=setTimeout(()=>{
      const error=new Error("AGENT_NATIVE_COMMAND_STALLED");
      error.code="AGENT_NATIVE_COMMAND_STALLED";
      reject(error);
    },timeoutMs);
  });
  try{return await Promise.race([Promise.resolve().then(run),deadline]);}
  finally{clearTimeout(timer);}
}

// Screenshot is a read-only operation, but the debugger attachment is not.
// Never retry an uncertain attachment, and never detach a debugger that this
// invocation did not successfully attach. Retry only a timed-out capture
// after confirmed detach and revalidation of the same authorized tab.
export async function captureOwnedScreenshot(chrome,tabId,revalidate){
  const target={tabId};
  const end=performance.now()+13_000;
  async function phase(name,run,limit){
    const remaining=Math.floor(end-performance.now());
    if(remaining<1)throw Error("SCREENSHOT_DEADLINE_EXCEEDED");
    try{return await withNativeCommandDeadline(run,Math.min(limit,remaining));}
    catch(error){
      if(error?.code!=="AGENT_NATIVE_COMMAND_STALLED")throw error;
      if(name==="capture"){
        const e=new Error("SCREENSHOT_CAPTURE_TIMEOUT");e.code="SCREENSHOT_CAPTURE_TIMEOUT";throw e;
      }
      // An attach/detach timeout means debugger state is uncertain. Retire
      // the worker via the existing watchdog recovery; do not replay.
      if(name==="attach"||name==="detach"){
        const e=new Error("AGENT_NATIVE_COMMAND_STALLED: screenshot."+name);
        e.code="AGENT_NATIVE_COMMAND_STALLED";throw e;
      }
      throw Error("SCREENSHOT_TAB_REVALIDATION_TIMEOUT");
    }
  }
  for(let attempt=1;attempt<=2;attempt++){
    // Keep a reserve for confirmed detach and ownership revalidation.
    if(end-performance.now()<2_000)throw Error("SCREENSHOT_DEADLINE_EXCEEDED");
    await phase("revalidate",revalidate,1_000);
    await phase("attach",()=>chrome.debugger.attach(target,"1.3"),1_500);
    let shot,error;
    try{
      shot=await phase("capture",()=>chrome.debugger.sendCommand(target,"Page.captureScreenshot",
        {format:"jpeg",quality:45,captureBeyondViewport:false}),Math.min(4_000,Math.max(1,Math.floor(end-performance.now()-2_000))));
    }catch(e){error=e;}
    // Do not suppress detach failure: attachment must be known released
    // before a retry, another command, or a successful screenshot receipt.
    try{await phase("detach",()=>chrome.debugger.detach(target),1_500);}
    catch(e){
      const uncertain=new Error("AGENT_NATIVE_COMMAND_STALLED: screenshot.detach");
      uncertain.code="AGENT_NATIVE_COMMAND_STALLED";throw uncertain;
    }
    if(error){
      if(error.code==="SCREENSHOT_CAPTURE_TIMEOUT"&&attempt===1)continue;
      throw error;
    }
    await phase("revalidate",revalidate,1_000);
    if(!shot?.data||shot.data.length>4_000_000)throw Error("SCREENSHOT_TOO_LARGE");
    return {pageId:tabId,image:{type:"image",mimeType:"image/jpeg",data:shot.data},captureAttempts:attempt};
  }
  throw Error("SCREENSHOT_CAPTURE_TIMEOUT");
}
