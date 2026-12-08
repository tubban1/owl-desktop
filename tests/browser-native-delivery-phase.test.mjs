import {describe,it,expect} from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {startNativeMessagingBroker} from "../connection-host/native-messaging-broker.mjs";

describe("native browser delivery failure classification",()=>{
  it("distinguishes queue, missing acknowledgement, and missing result without replay",async()=>{
    const dir=await fs.mkdtemp(path.join(os.tmpdir(),"owl-browser-delivery-"));
    let broker;
    try{
      const configPath=path.join(dir,"broker.json");
      broker=await startNativeMessagingBroker({port:0,configPath,deadlineMs:400});
      const {port,token}=JSON.parse(await fs.readFile(configPath,"utf8"));
      const post=async(op,body={})=>{
        const res=await fetch("http://127.0.0.1:"+port+"/v1/native/"+op,{method:"POST",headers:{authorization:"Bearer "+token,"content-type":"application/json"},body:JSON.stringify(body)});
        return {status:res.status,data:await res.json()};
      };
      await post("poll");
      const queue=broker.request("agent","click",{}).catch(error=>error);
      expect(await queue).toMatchObject({code:"NATIVE_EXTENSION_QUEUE_TIMEOUT",browserDeliveryPhase:"queue",outcomeUncertain:false});
      expect((await post("poll")).data.request).toBeNull();
      const ack=broker.request("agent","click",{}).catch(error=>error);
      const one=(await post("poll")).data.request;
      expect(one.op).toBe("click");
      expect(await ack).toMatchObject({code:"NATIVE_EXTENSION_ACK_TIMEOUT",browserDeliveryPhase:"ack",outcomeUncertain:true});
      expect((await post("ack",{id:one.id})).status).toBe(404);
      const result=broker.request("agent","click",{}).catch(error=>error);
      const two=(await post("poll")).data.request;
      await post("ack",{id:two.id});
      expect(await result).toMatchObject({code:"NATIVE_EXTENSION_RESULT_TIMEOUT",browserDeliveryPhase:"result",outcomeUncertain:true});
      expect((await post("result",{id:two.id,ok:true,result:{clicked:true}})).status).toBe(404);
      expect((await post("poll")).data.request).toBeNull();
      expect(broker.status().diagnostics).toMatchObject({dispatched:2,acknowledged:1,timedOut:3,accepted:0});
    }finally{await broker?.close();await fs.rm(dir,{recursive:true,force:true});}
  });
});
