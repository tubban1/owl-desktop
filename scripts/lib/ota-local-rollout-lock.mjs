import fs from "node:fs";
import path from "node:path";
import {randomBytes} from "node:crypto";

/**
 * Keep only one OTA transition active on a computer. An existing lock is
 * treated as "defer" (never as a failed release or reason to restart).
 * Fail closed on stale locks; owner inspection is required before removal.
 */
export function tryAcquireLocalRolloutLock(root, {
  filesystem=fs, pid=process.pid, now=Date.now, handoffTarget=null
}={}) {
  filesystem.mkdirSync(root,{recursive:true,mode:0o700});
  const file=path.join(root,"rollout.lock");
  const delegatedFile=path.join(root,"rollout.cutover.lock");
  if(filesystem.existsSync(delegatedFile))return null;
  const handoffToken=handoffTarget?randomBytes(32).toString("hex"):null;
  let fd;
  try {
    fd=filesystem.openSync(file,"wx",0o600);
  } catch(error) {
    if(error?.code==="EEXIST")return null;
    throw error;
  }
  try {
    filesystem.writeSync(fd,JSON.stringify({pid,at:now(),...(handoffToken?{handoffTarget,handoffToken}:{})}));
    if(filesystem.existsSync(delegatedFile)){filesystem.closeSync(fd);filesystem.unlinkSync(file);return null;}
    if(handoffToken){try{filesystem.unlinkSync(path.join(root,"rollout.handoff-used"));}catch(error){if(error?.code!=="ENOENT")throw error;}}
  }catch(error){
    try{filesystem.closeSync(fd)}catch{}
    try{filesystem.unlinkSync(file)}catch{}
    throw error;
  }
  let released=false;
  const unlock=()=>{
    if(released)return;
    released=true;
    try{filesystem.closeSync(fd)}finally{
      try{filesystem.unlinkSync(file)}catch(error){if(error?.code!=="ENOENT")throw error}
    }
  };
  // Issue the child grant only at cutover, after cloud lease, peer and local
  // admission checks. A queued launchd job must not use an old grant.
  unlock.authorizeHandoff=()=>{
    if(released||!handoffToken)throw Error("ROLL_HANDOFF_UNAVAILABLE");
    const bytes=Buffer.from(JSON.stringify({pid,at:now(),handoffTarget,handoffToken,handoffExpiresAt:now()+30000}));
    filesystem.ftruncateSync(fd,0);
    filesystem.writeSync(fd,bytes,0,bytes.length,0);
    filesystem.fsyncSync(fd);
    return handoffToken;
  };
  return unlock;
}

// An independently launched cutover may borrow exactly one parent lease for
// its pinned target. Keep a separate exclusive lock throughout the child
// transition; even if the parent times out, no second rollout can enter.
// A lost/stale lock fails closed and requires operator inspection.
export function tryAcquireDelegatedRolloutLock(root,{token,target,pid=process.pid,filesystem=fs,now=Date.now,parentAlive=(id)=>{try{process.kill(id,0);return true;}catch{return false;}}}={}){
  if(typeof token!=="string"||! /^[a-f0-9]{64}$/.test(token)||! /^[a-f0-9]{40}$/.test(target??""))return null;
  const file=path.join(root,"rollout.lock");
  const child=path.join(root,"rollout.cutover.lock");
  const used=path.join(root,"rollout.handoff-used");
  const matches=()=>{
    try{const r=JSON.parse(filesystem.readFileSync(file,"utf8"));
      return r.handoffToken===token&&r.handoffTarget===target&&Number.isSafeInteger(r.pid)&&r.pid>1&&parentAlive(r.pid)&&Number.isFinite(r.handoffExpiresAt)&&r.handoffExpiresAt>=now();
    }catch{return false;}
  };
  if(!matches())return null;
  let fd;
  try{fd=filesystem.openSync(child,"wx",0o600);}
  catch(error){if(error?.code==="EEXIST")return null;throw error;}
  let released=false;
  const release=()=>{
    if(released)return;released=true;
    try{filesystem.closeSync(fd);}finally{filesystem.unlinkSync(child);}
  };
  try{
    filesystem.writeSync(fd,JSON.stringify({pid,target,at:Date.now()}));
    if(!matches()){release();return null;}
    if(filesystem.existsSync(used)&&filesystem.readFileSync(used,"utf8")===token){release();return null;}
    // Only a holder of the exclusive child lock may record consumption.
    filesystem.writeFileSync(used,token,{mode:0o600});
    if(!matches()){release();return null;}
    return release;
  }catch(error){release();throw error;}
}
