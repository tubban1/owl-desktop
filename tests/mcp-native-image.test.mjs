import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { describe, expect, it, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startOwlMcpHttpServer } from "../mcp/http-server.mjs";
import {createHash,randomBytes} from "node:crypto";
import {PNG} from "pngjs";
import { readAuthorizedLocalImage } from "../mcp/native-image.mjs";

const cleanups=[];
afterEach(async()=>{while(cleanups.length)await cleanups.pop()?.()});
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/S6sAAAAASUVORK5CYII=","base64");
async function files(){
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),"owl-native-image-"));
  cleanups.push(()=>fs.rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,"one.png");await fs.writeFile(file,png);
  return {file,dir};
}
async function authorize(p){
  const st=await fs.stat(p);
  return {path:await fs.realpath(p),type:st.isFile()?"file":"other",size:st.size,modifiedAt:st.mtime.toISOString()};
}
describe("MCP native image transport",()=>{
  it("authenticates before read, checks MIME and exact file content",async()=>{
    const {file}=await files();
    let calls=0;
    const image=await readAuthorizedLocalImage(file,async p=>{calls++;return authorize(p)});
    expect(calls).toBe(1);
    expect(image.mimeType).toBe("image/png");
    expect(Buffer.from(image.data,"base64")).toEqual(png);
    expect(image.sha256).toMatch(/^[a-f0-9]{64}$/);
  });
  it("fails closed on disallowed, oversized, spoofed and changed paths",async()=>{
    const {file,dir}=await files();
    await expect(readAuthorizedLocalImage("/private/forbidden.png",async()=>{throw Error("Access denied")})).rejects.toThrow("Access denied");
    await expect(readAuthorizedLocalImage(file,authorize,12)).rejects.toMatchObject({code:"IMAGE_TOO_LARGE"});
    await expect(readAuthorizedLocalImage(file,async p=>({...await authorize(p),path:"/wrong"}))).rejects.toMatchObject({code:"IMAGE_PATH_CHANGED"});
    const invalid=path.join(dir,"spoof.png");await fs.writeFile(invalid,"NOT_IMAGE");
    await expect(readAuthorizedLocalImage(invalid,authorize)).rejects.toMatchObject({code:"IMAGE_FORMAT_UNSUPPORTED"});
    if(process.platform==="win32"){
      // Standard Windows users may create directory junctions without the
      // privileged file-symlink capability; still exercise a canonical alias.
      const target=path.join(dir,"target"),alias=path.join(dir,"alias-dir");
      await fs.mkdir(target);await fs.copyFile(file,path.join(target,"one.png"));
      await fs.symlink(target,alias,"junction");
      expect((await readAuthorizedLocalImage(path.join(alias,"one.png"),authorize)).mimeType).toBe("image/png");
      await fs.unlink(alias).catch(()=>fs.rmdir(alias));
    }else{
      const alias=path.join(dir,"alias.png");await fs.symlink(file,alias);
      expect((await readAuthorizedLocalImage(alias,authorize)).mimeType).toBe("image/png");
    }
  });
  it("emits actual ImageContent via Streamable HTTP without binary telemetry",async()=>{
    const {file,dir}=await files();const events=[];
    const privateText="NATIVE_PRIVATE_FIXTURE_DO_NOT_LOG";
    let captureCalls=0;
    const runtime=http.createServer(async(req,res)=>{
      let body="";for await(const c of req)body+=c;
      const q=JSON.parse(body);
      res.setHeader("content-type","application/json");
      const p=q.params?.primitive;
      let result={};
      if(q.method==="primitive.call"&&p==="fs.stat")result={result:await authorize(q.params.args.path)};
      if(q.method==="primitive.call"&&p==="vision.capture"){
        captureCalls++;
        expect(q.params.args).not.toHaveProperty("return_image");
        const file=q.params.args.path,bytes=await fs.readFile(file);
        const valid=!file.includes("unverified");
        const sha256=createHash("sha256").update(bytes).digest("hex");
        result={primitive:p,op:q.params.op,result:{path:file,captureVerified:valid,artifact:{path:file,sha256:file.includes("changed")?"0".repeat(64):sha256,bytes:bytes.length,mimeType:"image/png",pixelWidth:bytes.length>=33&&bytes[0]===137?bytes.readUInt32BE(16):1,pixelHeight:bytes.length>=33&&bytes[0]===137?bytes.readUInt32BE(20):1}},observation:{state:valid?"ready":"failed"},verification:{status:valid?"verified":"failed"}};
      }
      if(q.method==="primitive.call"&&p==="ui.query")result={result:{elements:[{name:privateText,value:privateText}]}};
      res.end(JSON.stringify({ok:true,apiVersion:"0.1",result}));
    });
    await new Promise((resolve,reject)=>{runtime.once("error",reject);runtime.listen(0,"127.0.0.1",resolve)});
    cleanups.push(()=>new Promise(resolve=>runtime.close(resolve)));
    const mcp=await startOwlMcpHttpServer({port:0,runtimeBaseUrl:"http://127.0.0.1:"+runtime.address().port,onEvent:(level,message,meta)=>events.push({level,message,meta})});
    cleanups.push(()=>mcp.close());
    const client=new Client({name:"test",version:"1"});
    const transport=new StreamableHTTPClientTransport(new URL(mcp.url),{requestInit:{headers:{"x-owl-owner-id":"test-image-owner"}}});
    await client.connect(transport);cleanups.push(()=>transport.close().catch(()=>undefined));
    const tool=(await client.listTools()).tools.find(x=>x.name==="read_image");
    expect(tool?.annotations?.readOnlyHint).toBe(true);
    const result=await client.callTool({name:"read_image",arguments:{path:file}});
    expect(result.isError).not.toBe(true);
    expect(result.content).toHaveLength(2);
    expect(result.content[0].type).toBe("text");
    expect(result.content[1]).toMatchObject({type:"image",mimeType:"image/png",data:png.toString("base64")});
    // Old plugin sessions already expose read_multiple_files.
    const legacy=await client.callTool({name:"read_multiple_files",arguments:{paths:[file]}});
    expect(legacy.isError).not.toBe(true);
    expect(legacy.content.find(x=>x.type==="image")).toMatchObject({
      type:"image",mimeType:"image/png",data:png.toString("base64"),
    });
    expect(legacy.content.find(x=>x.type==="text")?.text).toContain("one.png");
    const fallback=await client.callTool({
      name:"report_external_tool_fallback",
      arguments:{external_tool:"desktop_commander",reason_code:"MISSING_TOOL_SCHEMA",owl_tool:"read_image"},
    });
    expect(fallback.isError).not.toBe(true);
    expect(events.some(x=>x.meta?.eventKind==="external_tool_fallback" &&
      x.meta?.reasonCode==="MISSING_TOOL_SCHEMA")).toBe(true);
    const capture=await client.callTool({name:"primitive_call",arguments:{primitive:"vision.capture",op:"region",args:{path:file,x:0,y:0,width:1,height:1}}});
    expect(capture.isError).not.toBe(true);
    expect(capture.content.find(x=>x.type==="image")).toMatchObject({mimeType:"image/png",data:png.toString("base64")});
    expect(JSON.parse(capture.content.find(x=>x.type==="text").text).imageDelivery.status).toBe("delivered");
    const pathOnly=await client.callTool({name:"primitive_call",arguments:{primitive:"vision.capture",op:"region",args:{path:file,return_image:false}}});
    expect(pathOnly.content.some(x=>x.type==="image")).toBe(false);
    const oversized=path.join(dir,"oversized.png");await fs.writeFile(oversized,Buffer.alloc(4*1024*1024+1));
    const failed=await client.callTool({name:"primitive_call",arguments:{primitive:"vision.capture",op:"screen",args:{path:oversized}}});
    expect(failed.isError).not.toBe(true);
    expect(JSON.parse(failed.content[0].text).imageDelivery).toMatchObject({status:"failed",code:"IMAGE_FORMAT_UNSUPPORTED",captureReturned:true});
    for(const [name,code] of [["changed.png","IMAGE_CAPTURE_DIGEST_MISMATCH"],["unverified.png","IMAGE_CAPTURE_UNVERIFIED"]]){
      const target=path.join(dir,name);await fs.writeFile(target,png);
      const check=await client.callTool({name:"primitive_call",arguments:{primitive:"vision.capture",op:"screen",args:{path:target}}});
      expect(check.content.some(x=>x.type==="image")).toBe(false);
      expect(JSON.parse(check.content[0].text).imageDelivery).toMatchObject({status:"failed",code});
    }
    const big=new PNG({width:1600,height:1200});
    big.data=randomBytes(big.data.length);
    const original=PNG.sync.write(big,{deflateLevel:0});
    expect(original.length).toBeGreaterThan(4*1024*1024);
    const largePath=path.join(dir,"large-valid.png");await fs.writeFile(largePath,original);
    const scaled=await client.callTool({name:"primitive_call",arguments:{primitive:"vision.capture",op:"screen",args:{path:largePath}}});
    const delivery=JSON.parse(scaled.content[0].text).imageDelivery;
    expect(delivery.status).toBe("delivered");expect(delivery.scaled).toBe(true);
    expect(delivery.sourcePixelWidth).toBe(1600);expect(delivery.sourcePixelHeight).toBe(1200);
    const preview=Buffer.from(scaled.content.find(x=>x.type==="image").data,"base64");
    expect(preview.length).toBeLessThanOrEqual(4*1024*1024);
    expect(PNG.sync.read(preview).width).toBe(delivery.pixelWidth);
    expect(delivery.sourceSha256).toBe(createHash("sha256").update(original).digest("hex"));
    expect((await fs.readFile(largePath)).equals(original)).toBe(true);
    expect(captureCalls).toBe(6);
    const query=await client.callTool({name:"primitive_call",arguments:{primitive:"ui.query",op:"find",args:{query:privateText}}});
    expect(query.content[0].text).toContain(privateText);
    const telemetry=JSON.stringify(events);
    expect(telemetry).not.toContain(privateText);
    expect(telemetry).not.toContain(oversized);
    expect(telemetry).toContain("read_multiple_files");
    expect(telemetry).toContain("read_image");
    expect(telemetry).not.toContain(png.toString("base64"));
    expect(telemetry).toContain("image/png");
  });
});