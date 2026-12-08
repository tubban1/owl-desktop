#!/usr/bin/env node
// Lightweight regression without Chromium, cookies, or global test dependencies.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {execFileSync} from "node:child_process";
import {createNativeAgentExecutor} from "../chrome-agent-native/agent-executor.mjs";
import {attestExtensionBuild} from "../chrome-agent-native/build-attestation.mjs";
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),"..");
const extension=path.join(root,"chrome-agent-native");
const m=JSON.parse(fs.readFileSync(path.join(extension,"manifest.json"),"utf8"));
const expectedCommit=execFileSync("git",["rev-parse","HEAD"],{cwd:root,encoding:"utf8"}).trim();
const {extensionBuildIdentity:build}=await import("../chrome-agent-native/build-identity.generated.mjs");
assert.equal(m.version,build.version);
assert.equal(build.commit,expectedCommit);
assert.match(build.fingerprint,/^[0-9a-f]{64}$/);
const original=fs.readFileSync(path.join(extension,"service-worker.mjs"),"utf8");
assert.match(original,/import \{extensionBuildIdentity\} from "\.\/build-identity\.generated\.mjs"/);
assert.equal(await attestExtensionBuild(build,m.version,
  async file=>fs.readFileSync(path.join(extension,file))),true);
assert.equal(await attestExtensionBuild({...build,fingerprint:"0".repeat(64)},m.version,
  async file=>fs.readFileSync(path.join(extension,file))),false);
assert.match(original,/createNativeAgentExecutor\(chrome,chrome\.storage\.session,\s*extensionBuildIdentity,sourceAttestation\)/);
const popup=fs.readFileSync(path.join(extension,"popup.mjs"),"utf8");
assert.match(popup,/s\.build\.commit\.slice\(0,12\)/);
assert.match(popup,/Build identity unverified/);
const blankStore={get:async()=>({}),set:async()=>{},remove:async()=>{}};
const mockChrome={runtime:{getManifest:()=>({version:m.version})},storage:{session:blankStore,local:blankStore}};
const good=createNativeAgentExecutor(mockChrome,blankStore,build,Promise.resolve(true));
const goodInfo=await good.run({owner:"build-audit",op:"extension_info"});
assert.equal(goodInfo.buildVerified,true);
assert.equal(goodInfo.build.commit,expectedCommit);
const bad=createNativeAgentExecutor(mockChrome,blankStore,{...build,version:"0.0.0"},Promise.resolve(true));
const badInfo=await bad.run({owner:"build-audit",op:"extension_info"});
assert.equal(badInfo.buildVerified,false);
assert.equal(badInfo.build,null);
const malformed=createNativeAgentExecutor(mockChrome,blankStore,{...build,commit:"invalid"},Promise.resolve(true));
const malformedInfo=await malformed.run({owner:"build-audit",op:"extension_info"});
assert.equal(malformedInfo.buildVerified,false);
assert.equal(malformedInfo.build,null);
console.log(JSON.stringify({pass:true,version:build.version,gitCommit:build.commit.slice(0,12),fingerprint:build.fingerprint.slice(0,12),tests:13}));
