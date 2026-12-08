#!/usr/bin/env node
// Produce an identity bound to the committed extension sources, not to the
// old release's marketing version. No Chrome profile, token, or tab access.
import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {EXTENSION_SOURCE_FILES} from "../chrome-agent-native/build-attestation.mjs";

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const ext=path.join(root,"chrome-agent-native");
const output=path.join(ext,"build-identity.generated.mjs");
const manifest=JSON.parse(fs.readFileSync(path.join(ext,"manifest.json"),"utf8"));
const args=new Set(process.argv.slice(2));
const git=(...params)=>execFileSync("git",params,{cwd:root,encoding:"utf8",timeout:10_000}).trim();
const head=git("rev-parse","HEAD");
const files=EXTENSION_SOURCE_FILES;
const actual=fs.readdirSync(ext).filter(name=>
  /\.(mjs|html|json)$/.test(name)&&name!=="build-identity.generated.mjs");
if(JSON.stringify([...files].sort())!==JSON.stringify(actual.sort())){
  throw Error("EXTENSION_ATTESTATION_FILE_LIST_INCOMPLETE");
}
const sha=createHash("sha256");
for(const name of files){
  const data=fs.readFileSync(path.join(ext,name));
  sha.update(name+"\0").update(data).update("\0");
}
const fingerprint=sha.digest("hex");
const identity={
  version:manifest.version,
  commit:head,
  fingerprint,
  builtAt:new Date().toISOString(),
  source:"owl-desktop"
};

if(!/^\d+\.\d+\.\d+$/.test(identity.version))throw Error("EXTENSION_VERSION_INVALID");
if(!/^[a-f0-9]{40}$/.test(identity.commit))throw Error("EXTENSION_COMMIT_INVALID");
const dirty=git("status","--porcelain","--untracked-files=all","--","chrome-agent-native")
  .split("\n").filter(Boolean);
if(args.has("--release-check")){
  if(dirty.length)throw Error("EXTENSION_SOURCE_UNCOMMITTED");
  const lastManifestCommit=git("log","-1","--format=%H","--","chrome-agent-native/manifest.json");
  const lastExtensionCommit=git("log","-1","--format=%H","--","chrome-agent-native");
  if(lastManifestCommit!==lastExtensionCommit)throw Error("EXTENSION_VERSION_BUMP_REQUIRED");
  let previousVersion=null;
  try {
    previousVersion=JSON.parse(git("show",lastManifestCommit+"^:chrome-agent-native/manifest.json")).version;
  } catch { /* first commit of a newly created extension */ }
  if(previousVersion){
    const parts=v=>v.split(".").map(Number);
    const a=parts(identity.version),b=parts(previousVersion);
    const newer=a.some((part,i)=>part>b[i]&&a.slice(0,i).every((x,j)=>x===b[j]));
    if(!newer)throw Error("EXTENSION_VERSION_NOT_INCREASED");
  }
  console.log(JSON.stringify({releaseReady:true,version:identity.version,previousVersion,commit:head.slice(0,12),fingerprint:fingerprint.slice(0,12)}));
  process.exit(0);
}
const rendered="// Generated from committed extension sources; DO NOT EDIT.\n"+
  "export const extensionBuildIdentity = Object.freeze("+JSON.stringify(identity,null,2)+");\n";
if(args.has("--check")){
  if(!fs.existsSync(output))throw Error("EXTENSION_BUILD_IDENTITY_MISSING");
  const existing=fs.readFileSync(output,"utf8");
  if(existing!==rendered && (
    // Only volatile builtAt may differ; verify all security-relevant fields.
    !existing.includes('"commit": "'+head+'"')||
    !existing.includes('"fingerprint": "'+fingerprint+'"')||
    !existing.includes('"version": "'+identity.version+'"')
  ))throw Error("EXTENSION_BUILD_IDENTITY_STALE");
  console.log(JSON.stringify({verified:true,version:identity.version,commit:head.slice(0,12),fingerprint:fingerprint.slice(0,12)}));
  process.exit(0);
}
if(args.has("--strict")&&dirty.length)throw Error("EXTENSION_SOURCE_UNCOMMITTED");
fs.writeFileSync(output,rendered,{mode:0o644});
console.log(JSON.stringify({created:true,version:identity.version,commit:head.slice(0,12),fingerprint:fingerprint.slice(0,12),dirtySourceFiles:dirty.length}));
