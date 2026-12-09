#!/usr/bin/env node
// Installs the independent OTA runner without restarting running OWL services.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {spawnSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import {fileURLToPath} from "node:url";
import {otaRoot} from "./lib/ota-client.mjs";
const project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const stable=path.join(os.homedir(),".owl-lab","version-sync","desktop","agent","scripts");
const task=path.join(stable,"auto-version-updater.mjs");
// Install a separate, file-permission-restricted credential for one localhost
// telemetry endpoint. Reinstall is idempotent and does not rotate live keys.
fs.mkdirSync(otaRoot,{recursive:true,mode:0o700});
const activityTokenFile=path.join(otaRoot,"activity-token");
if(!fs.existsSync(activityTokenFile)){
 fs.writeFileSync(activityTokenFile,randomBytes(32).toString("base64url")+"\n",
  {flag:"wx",mode:0o600});
}
const activityStat=fs.statSync(activityTokenFile);
if(!activityStat.isFile()||(process.platform!=="win32"&&(activityStat.mode & 0o077)))
 throw Error("OTA_ACTIVITY_TOKEN_PERMISSIONS_INVALID");
if(!/^[A-Za-z0-9_-]{43}$/.test(fs.readFileSync(activityTokenFile,"utf8").trim()))
 throw Error("OTA_ACTIVITY_TOKEN_INVALID");

if(!fs.existsSync(path.join(otaRoot,"device-private.pem"))||
   !fs.existsSync(path.join(otaRoot,"coordinator.json")))
 throw Error("OTA_NOT_CONFIGURED_FAIL_CLOSED");
const copies=[
 ["scripts/auto-version-updater.mjs","auto-version-updater.mjs"],
 ["scripts/lib/ota-client.mjs","lib/ota-client.mjs"],
 ["scripts/lib/ota-ci.mjs","lib/ota-ci.mjs"],
 ["scripts/lib/ota-retry-policy.mjs","lib/ota-retry-policy.mjs"],
 ["scripts/lib/ota-receipt.mjs","lib/ota-receipt.mjs"],
 ["scripts/lib/ota-local-rollout-lock.mjs","lib/ota-local-rollout-lock.mjs"],
 ["scripts/lib/ota-activation-policy.mjs","lib/ota-activation-policy.mjs"],
 ["scripts/lib/mac-native-host-protection.mjs","lib/mac-native-host-protection.mjs"],
 ["scripts/lib/mac-release-startup.mjs","lib/mac-release-startup.mjs"],
 ["scripts/lib/mac-release-name.mjs","lib/mac-release-name.mjs"],
 ["scripts/lib/mac-release-startup-selection.mjs","lib/mac-release-startup-selection.mjs"],
 ["scripts/lib/mac-orphan-dev-runtime.mjs","lib/mac-orphan-dev-runtime.mjs"],
 ["scripts/lib/mac-postactivation-health.mjs","lib/mac-postactivation-health.mjs"],
 ["scripts/lib/ota-mac-guard-sync.mjs","lib/ota-mac-guard-sync.mjs"],
 ["scripts/lib/ota-mac-tunnel-health.mjs","lib/ota-mac-tunnel-health.mjs"],
 ["scripts/lib/mac-port-availability.mjs","lib/mac-port-availability.mjs"],
 ["scripts/lib/version-sync.mjs","lib/version-sync.mjs"],
 ["scripts/lib/device-version-state.mjs","lib/device-version-state.mjs"],
 ...(process.platform==="darwin"?[["scripts/mac-safe-cutover.mjs","mac-safe-cutover.mjs"]]:
 [["scripts/windows/verified-dev-cutover.ps1","windows/verified-dev-cutover.ps1"],
  ["scripts/windows/ota-post-activation-watch.ps1","windows/ota-post-activation-watch.ps1"],
  ["scripts/windows/hidden-scheduled-task.vbs","windows/hidden-scheduled-task.vbs"],
  ["scripts/windows/cleanup-completed-rollout.ps1","windows/cleanup-completed-rollout.ps1"]])
];
for(const [source,dest] of copies){
 const target=path.join(stable,dest);
 fs.mkdirSync(path.dirname(target),{recursive:true,mode:0o700});
 fs.copyFileSync(path.join(project,source),target);
}
function run(bin,args,{ignore=false}={}){
 const r=spawnSync(bin,args,{timeout:15000,windowsHide:true,encoding:"utf8"});
 if(r.status!==0&&!ignore)throw Error("OTA_INSTALL_COMMAND_FAILED:"+bin+":"+String(r.error?.code??r.status)+":"+String(r.stderr||"").slice(-250));
}
function xml(s){return s.replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll('"',"&quot;")}
if(process.platform==="darwin"){
 const agents=path.join(os.homedir(),"Library","LaunchAgents");
 fs.mkdirSync(agents,{recursive:true});
 for(const [label,mode,seconds] of [["fan.fde.owl.ota-heartbeat","heartbeat",30],["fan.fde.owl.ota-promote","tick",600]]){
  const target=path.join(agents,label+".plist");
  const body='<?xml version="1.0" encoding="UTF-8"?>\n'+
   '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'+
   '<plist version="1.0"><dict><key>Label</key><string>'+label+'</string>'+
   '<key>ProgramArguments</key><array><string>'+xml(process.execPath)+'</string><string>'+
     xml(task)+'</string><string>'+mode+'</string></array>'+
   '<key>StartInterval</key><integer>'+seconds+'</integer>'+
   '<key>RunAtLoad</key><true/>'+
   '<key>StandardOutPath</key><string>'+xml(path.join(otaRoot,mode+".out.log"))+'</string>'+
   '<key>StandardErrorPath</key><string>'+xml(path.join(otaRoot,mode+".err.log"))+'</string>'+
   '</dict></plist>';
  const temp=target+"."+process.pid+".tmp";
  try{fs.writeFileSync(temp,body,{mode:0o600,flag:"wx"});fs.renameSync(temp,target)}finally{try{fs.unlinkSync(temp)}catch{}}
  const domain="gui/"+process.getuid();
  run("/bin/launchctl",["bootout",domain+"/"+label],{ignore:true});
  run("/bin/launchctl",["bootstrap",domain,target]);
 }
}else if(process.platform==="win32"){
 // Windows Task Scheduler runs node/powershell in the interactive desktop
 // and may flash a visible console. WScript hides the full child process
 // tree while waiting, preserving Task Scheduler's real exit/result code.
 const wrapper=path.join(stable,"windows","hidden-scheduled-task.vbs");
 const host=path.join(process.env.SystemRoot||"C:/Windows","System32","wscript.exe");
 for(const [name,mode,minutes] of [
  ["OWL-LAB-OTA-Heartbeat","heartbeat",1],
  ["OWL-LAB-OTA-Promote","promote",10],
  ["OWL-LAB-OTA-PostActivation-Watch","watch",1]]){
  const action='"'+host+'" //B //Nologo "'+wrapper+'" '+mode;
  run("schtasks.exe",["/Create","/SC","MINUTE","/MO",String(minutes),"/TN",name,"/TR",action,"/F"]);
 }
}else throw Error("OTA_INSTALL_UNSUPPORTED_PLATFORM");
console.log(JSON.stringify({installed:true,platform:process.platform,heartbeatSeconds:60,
 activationSchedule:"when-online-with-peer-health-and-cloud-lease",
 crossDeviceLeaseRequired:true,sourceCheckoutChanged:false,liveServiceRestarted:false}));
