// Canonical executable/document assets for the unpacked OWL Agent Browser.
// Native Host and the running Chrome worker independently hash these bytes.
// Add any new root-level .mjs/.html/.json to this list (the stamper enforces it).
export const EXTENSION_SOURCE_FILES=Object.freeze([
  "agent-executor.mjs","bound-select.mjs","build-attestation.mjs","command-watchdog.mjs",
  "download-workflow.mjs","file-drop-zone.mjs","file-inputs.mjs",
  "form-controls.mjs","manifest.json","p2-capabilities.mjs",
  "p2-interactions.mjs","popup.html","popup.mjs","rich-editor.mjs",
  "service-worker.mjs","trusted-select.mjs","trusted-text-field.mjs",
  "virtual-cursor.mjs"
]);

export async function attestExtensionBuild(identity, manifestVersion, readBytes, subtle=globalThis.crypto?.subtle) {
  if(!identity || identity.version!==manifestVersion ||
     !/^[a-f0-9]{40}$/.test(identity.commit||"") ||
     !/^[a-f0-9]{64}$/.test(identity.fingerprint||"") || !subtle)
    return false;
  try{
    const encoder=new TextEncoder(),parts=[];
    let length=0;
    for(const file of EXTENSION_SOURCE_FILES){
      const bytes=new Uint8Array(await readBytes(file));
      const name=encoder.encode(file+"\0");
      parts.push(name,bytes,new Uint8Array([0]));
      length+=name.length+bytes.length+1;
    }
    const input=new Uint8Array(length);
    let offset=0;
    for(const part of parts){input.set(part,offset);offset+=part.length;}
    const hash=new Uint8Array(await subtle.digest("SHA-256",input));
    const actual=[...hash].map(x=>x.toString(16).padStart(2,"0")).join("");
    return actual===identity.fingerprint;
  }catch{return false;}
}
