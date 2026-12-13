import {PNG} from "pngjs";
import {createHash} from "node:crypto";
import {MAX_NATIVE_IMAGE_BYTES,readAuthorizedLocalImageBytes} from "./native-image.mjs";
const MAX_CAPTURE_BYTES=64*1024*1024,MAX_PIXELS=50_000_000;
const reject=code=>{throw Object.assign(Error(code),{code});};
export async function projectVerifiedCapture(artifact,authorize){
 if(!artifact||typeof artifact.path!=="string"||!Number.isSafeInteger(artifact.pixelWidth)||!Number.isSafeInteger(artifact.pixelHeight)||
   artifact.pixelWidth<1||artifact.pixelHeight<1||artifact.pixelWidth*artifact.pixelHeight>MAX_PIXELS)
   reject("IMAGE_CAPTURE_METADATA_INVALID");
 const source=await readAuthorizedLocalImageBytes(artifact.path,authorize,MAX_CAPTURE_BYTES);
 if(source.sha256!==artifact.sha256||source.bytes!==artifact.bytes||source.mimeType!==artifact.mimeType)
   reject("IMAGE_CAPTURE_DIGEST_MISMATCH");
 if(source.mimeType!=="image/png"||source.data.length<33||
    source.data.readUInt32BE(16)!==artifact.pixelWidth||source.data.readUInt32BE(20)!==artifact.pixelHeight)
    reject("IMAGE_CAPTURE_DIMENSION_MISMATCH");
 let data=source.data,pixelWidth=artifact.pixelWidth,pixelHeight=artifact.pixelHeight;
 if(source.bytes>MAX_NATIVE_IMAGE_BYTES){
  let decoded;
  try{decoded=PNG.sync.read(source.data,{checkCRC:true});}catch{reject("IMAGE_CAPTURE_DECODE_FAILED");}
  if(decoded.width!==pixelWidth||decoded.height!==pixelHeight)reject("IMAGE_CAPTURE_DIMENSION_MISMATCH");
  for(const limit of [1600,1200,960,720]){
   const scale=Math.min(1,limit/Math.max(decoded.width,decoded.height));
   pixelWidth=Math.max(1,Math.floor(decoded.width*scale));pixelHeight=Math.max(1,Math.floor(decoded.height*scale));
   const out=new PNG({width:pixelWidth,height:pixelHeight});
   // Area averaging preserves thin lines better than dropping source pixels.
   for(let y=0;y<pixelHeight;y++)for(let x=0;x<pixelWidth;x++){
    const x0=Math.floor(x*decoded.width/pixelWidth),x1=Math.max(x0+1,Math.floor((x+1)*decoded.width/pixelWidth));
    const y0=Math.floor(y*decoded.height/pixelHeight),y1=Math.max(y0+1,Math.floor((y+1)*decoded.height/pixelHeight));
    let r=0,g=0,b=0,a=0,n=0;
    for(let sy=y0;sy<y1;sy++)for(let sx=x0;sx<x1;sx++){
     const i=(sy*decoded.width+sx)*4;r+=decoded.data[i];g+=decoded.data[i+1];b+=decoded.data[i+2];a+=decoded.data[i+3];n++;
    }
    const j=(y*pixelWidth+x)*4;out.data[j]=Math.round(r/n);out.data[j+1]=Math.round(g/n);out.data[j+2]=Math.round(b/n);out.data[j+3]=Math.round(a/n);
   }
   data=PNG.sync.write(out,{deflateLevel:6});
   if(data.length<=MAX_NATIVE_IMAGE_BYTES)break;
  }
  if(data.length>MAX_NATIVE_IMAGE_BYTES)reject("IMAGE_PREVIEW_TOO_LARGE");
 }
 return {data:data.toString("base64"),mimeType:"image/png",bytes:data.length,sha256:createHash("sha256").update(data).digest("hex"),
  pixelWidth,pixelHeight,sourceSha256:source.sha256,sourceBytes:source.bytes,sourcePixelWidth:artifact.pixelWidth,sourcePixelHeight:artifact.pixelHeight,
  scaled:pixelWidth!==artifact.pixelWidth||pixelHeight!==artifact.pixelHeight};
}
