// Release code, installed disk source and the live Chrome worker are separate
// facts. A connected native bridge never proves a new worker is running.
import fs from "node:fs";
import path from "node:path";
import {createHash} from "node:crypto";
import {EXTENSION_SOURCE_FILES} from "../../chrome-agent-native/build-attestation.mjs";

export function expectedBrowserRelease(root,commit){
  try{
    const dir=path.join(root,"chrome-agent-native");
    const version=JSON.parse(fs.readFileSync(path.join(dir,"manifest.json"),"utf8")).version;
    const hash=createHash("sha256");
    for(const file of EXTENSION_SOURCE_FILES) hash.update(file+"\0").update(fs.readFileSync(path.join(dir,file))).update("\0");
    if(!/^\d+\.\d+\.\d+$/.test(version)||! /^[a-f0-9]{40}$/.test(commit??""))return null;
    return {version,commit,fingerprint:hash.digest("hex")};
  }catch{return null;}
}
export function browserReleaseAlignment(expected,live){
  if(!expected)return {status:"expected-release-unverified",ready:false,expected:null};
  const runningVersion=typeof live?.version==="string"?live.version:null;
  const runningCommit=live?.buildVerified===true?live.build?.commit??null:null;
  const runningFingerprint=live?.buildVerified===true?live.build?.fingerprint??null:null;
  const running={version:runningVersion,commit:runningCommit,fingerprint:runningFingerprint};
  let status;
  if(!runningVersion)status="live-worker-unverified";
  else if(runningVersion!==expected.version)status="extension-version-drift";
  else if(!runningCommit||!runningFingerprint)status="live-build-unverified";
  else if(runningFingerprint!==expected.fingerprint)status="extension-content-drift";
  else if(runningCommit!==expected.commit)status="extension-source-match-release-stamp-drift";
  else status="aligned";
  // Desktop-only commits do not require reloading identical attested extension code.
  const ready=status==="aligned"||status==="extension-source-match-release-stamp-drift";
  return {status,ready,exactReleaseStamp:status==="aligned",expected,running,
    nextAction:ready?null:
    "Check Chrome's registered unpacked-extension directory against the verified release; install verified files there, then reload through authorized Chrome management and recheck the live worker. Do not treat Desktop activation as Browser activation."};
}
