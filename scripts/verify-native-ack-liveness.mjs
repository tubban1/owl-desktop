#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {startNativeMessagingBroker} from "../connection-host/native-messaging-broker.mjs";
import {awaitNativeChromeReply} from "../connection-host/native-messaging-host.mjs";
let clock=100_000;
const dir=await fs.mkdtemp(path.join(os.tmpdir(),"owl-native-liveness-"));
const config=path.join(dir,"broker.json");
let broker;
try {
  broker=await startNativeMessagingBroker({
    port:0,configPath:config,deadlineMs:15_000,now:()=>clock
  });
  const {port,token}=JSON.parse(await fs.readFile(config,"utf8"));
  const post=async(route,body={})=>{
    const res=await fetch("http://127.0.0.1:"+port+route,{
      method:"POST",headers:{authorization:"Bearer "+token,
        "content-type":"application/json"},body:JSON.stringify(body)});
    return {status:res.status,data:await res.json()};
  };
  await post("/v1/native/poll");
  const first=broker.request("owner","snapshot");
  const firstPolled=(await post("/v1/native/poll")).data.request;
  assert.ok(firstPolled?.id);
  assert.equal((await post("/v1/native/ack",{id:firstPolled.id})).status,200);
  clock+=9_000;
  assert.equal(broker.status().connected,true,
    "an acknowledged in-flight Chrome command does not disconnect at 8 seconds");
  const second=broker.request("owner","extension_info");
  await post("/v1/native/result",{id:firstPolled.id,ok:true,result:{done:true}});
  assert.deepEqual(await first,{done:true});
  const secondPolled=(await post("/v1/native/poll")).data.request;
  assert.equal(secondPolled.op,"extension_info");
  await post("/v1/native/result",{id:secondPolled.id,ok:true,result:{version:"0.4.22"}});
  assert.equal((await second).version,"0.4.22");
  clock+=9_000;
  assert.equal(broker.status().connected,false,
    "polling staleness with no active ACK is an actual not-connected state");
  await assert.rejects(broker.request("owner","snapshot"),/NATIVE_EXTENSION_NOT_CONNECTED/);
  const responses=new Map();
  const done=awaitNativeChromeReply(responses,"fast",2000);
  assert.equal(typeof responses.get("fast"),"function");
  responses.get("fast")({id:"fast",ok:true});
  assert.deepEqual(await done,{id:"fast",ok:true});
  assert.equal(responses.size,0);
  const timed=await awaitNativeChromeReply(responses,"timeout",10);
  assert.equal(timed.error,"NATIVE_EXTENSION_TIMEOUT");
  assert.equal(responses.size,0);
  console.log(JSON.stringify({pass:true,tests:["inflight ACK preserves liveness","queued call executes","eventual true disconnection detected","native reply clears timer and callback"]}));
}finally{await broker?.close();await fs.rm(dir,{recursive:true,force:true});}
