import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {applyRuntimePermissionModes,normalizeRuntimePermissionModes,RUNTIME_PERMISSION_DEFINITIONS} from "../../electron/services/runtime-permissions.mjs";

export const DEV_PERMISSION_FLAG_NAMES=Object.freeze([
 "ALLOWED_DIRECTORIES","OWL_WAKE_NAME","OWL_ALIASES",
 "ALLOW_WRITE","ALLOW_DELETE","ALLOW_SHELL","ALLOW_ROLLBACK","ALLOW_GIT_PUSH",
 "OWL_APPROVAL_MODE","OWL_APPROVAL_ACTIONS","OWL_SCOPED_CAPABILITIES",
 "OWL_SCOPED_ACTION_ALLOWLIST","OWL_HUMAN_APPROVAL_ENFORCE",
 "OWL_HUMAN_APPROVAL_PUBLIC_KEY_B64"
]);
export const devPermissionStatusFile=root=>path.join(root,"dev-permission-status.json");

export function readPublicApprovalSigner(userDataRoot){
 try{
  const p=path.join(userDataRoot,"human-approval-signer.json");
  const stat=fs.lstatSync(p);
  if(!stat.isFile()||stat.isSymbolicLink()||stat.mode&0o077)return null;
  const row=JSON.parse(fs.readFileSync(p,"utf8"));
  return typeof row.publicKeyB64==="string"&&row.publicKeyB64.length<1024
   ?row.publicKeyB64:null;
 }catch{return null;}
}

// Saved folder selections are durable even while a volume is disconnected.
// Runtime resolves existing real paths at access time; never broaden a grant
// merely because a saved path is temporarily missing. Commas cannot be encoded
// in the current Runtime's comma-delimited root contract.
export function normalizeSavedDirectoryRoots(values){
 if(!Array.isArray(values))return [];
 return [...new Set(values.filter(v=>typeof v==="string"&&path.isAbsolute(v)&&
    !v.includes(",")&&!v.includes("\0")&&v.trim()===v).map(v=>path.resolve(v)))];
}
export function buildDevRuntimePermissionPolicy({settingsFile,userDataRoot,
 requiredRoots=[],defaultRoots=[],directoryOverride=""}){
 const raw=JSON.parse(fs.readFileSync(settingsFile,"utf8"));
 const permissionModes=normalizeRuntimePermissionModes(raw.runtimePermissionModes);
 const publicKey=readPublicApprovalSigner(userDataRoot);
 const env=new Map();
 const selected=Array.isArray(raw.allowedDirectories)?raw.allowedDirectories:defaultRoots;
 // An explicitly constrained launch environment is a ceiling, not a way
 // to re-grant folders the user later removes from Desktop.
 const requested=normalizeSavedDirectoryRoots([...selected,...requiredRoots]);
 const ceiling=normalizeSavedDirectoryRoots(directoryOverride.split(",").map(x=>x.trim()));
 const roots=directoryOverride.trim()?requested.filter(root=>ceiling.some(limit=>{
  const relative=path.relative(limit,root);
  return relative===""||(!path.isAbsolute(relative)&&relative!==".."&&!relative.startsWith(".."+path.sep));
 })):requested;
 env.set("ALLOWED_DIRECTORIES",roots.join(","));
 env.set("OWL_WAKE_NAME",typeof raw.wakeName==="string"&&raw.wakeName.trim()?raw.wakeName.trim():"OWL");
 env.set("OWL_ALIASES",Array.isArray(raw.wakeAliases)?raw.wakeAliases.filter(v=>typeof v==="string").map(v=>v.trim()).filter(Boolean).join(","):"");
 const digest=()=>createHash("sha256").update(JSON.stringify([...env.entries()].sort(([a],[b])=>a.localeCompare(b)))).digest("hex");
 // Only explicitly selected states influence the dev Runtime. Never inherit
 // flags from production ~/.owl/runtime.env.
 try{
  applyRuntimePermissionModes(env,{runtimePermissionModes:permissionModes},{
   humanApprovalPublicKey:publicKey,runtimeSignedApprovalSupported:true
  });
 }catch(error){
  // Fail closed. Missing signing keys must never enable unreviewed deletion.
  for(const [key,spec] of Object.entries(RUNTIME_PERMISSION_DEFINITIONS))
   env.set(spec.env,permissionModes[key]==="enabled"&&
      !(key==="shell"&&permissionModes.delete==="review")?"true":"false");
  env.set("OWL_APPROVAL_MODE","enforce");
  env.set("OWL_APPROVAL_ACTIONS","__none__");
  env.set("OWL_SCOPED_CAPABILITIES","0");
  env.set("OWL_HUMAN_APPROVAL_ENFORCE","0");
  env.set("OWL_SCOPED_ACTION_ALLOWLIST","");
  return {env:Object.fromEntries(env),modes:permissionModes,reviewReady:false,
   reason:/SIGNER/.test(String(error))?"SIGNER_REQUIRED":"REVIEW_POLICY_UNAVAILABLE",
   digest:digest()};
 }
 return {env:Object.fromEntries(env),modes:permissionModes,reviewReady:true,
  reason:null,digest:digest()};
}

export function writeDevRuntimePermissionStatus(file,state){
 fs.mkdirSync(path.dirname(file),{recursive:true,mode:0o700});
 const target=file+"."+process.pid+".tmp";
 const {env={},...rest}=state;
 // Status is informational; never persist public-key material or secrets.
 const flags=Object.fromEntries(Object.entries(env).filter(([key])=>
  DEV_PERMISSION_FLAG_NAMES.includes(key)&&key!=="OWL_HUMAN_APPROVAL_PUBLIC_KEY_B64"));
 fs.writeFileSync(target,JSON.stringify({...rest,flags})+"\n",{mode:0o600});
 fs.renameSync(target,file);
}
export function readDevRuntimePermissionStatus(file){
 try{
  const s=fs.lstatSync(file);
  if(!s.isFile()||s.isSymbolicLink()||s.mode&0o077)return null;
  const row=JSON.parse(fs.readFileSync(file,"utf8"));
  if(row?.version!==1||!Number.isSafeInteger(row?.ownerPid)||
    !row.flags||typeof row.flags!=="object"||Array.isArray(row.flags))return null;
  return row;
 }catch{return null;}
}
