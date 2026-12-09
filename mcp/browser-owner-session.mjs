import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const tokenPattern = /^v1\.[a-f0-9]{64}\.[a-f0-9]{64}$/;
function invalidToken() {
  return Object.assign(new Error("Invalid or unrecognized private browser session token. Recover the original token or explicitly start a new isolated session."), {code:"BROWSER_SESSION_TOKEN_INVALID"});
}
function loadKey(file) {
  if (!file) return randomBytes(32); // isolated SDK tests without a production state root
  fs.mkdirSync(path.dirname(file), {recursive:true,mode:0o700});
  try {
    const fd=fs.openSync(file,"wx",0o600);
    try { fs.writeFileSync(fd,randomBytes(32)); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
  } catch (error) {
    if (error?.code!=="EEXIST") throw error;
  }
  const stat=fs.lstatSync(file);
  if (!stat.isFile() || (process.platform!=="win32" && (stat.mode&0o077)!==0))
    throw Error("BROWSER_SESSION_KEY_NOT_PRIVATE");
  const key=fs.readFileSync(file);
  if (key.length!==32) throw Error("BROWSER_SESSION_KEY_INVALID");
  return key;
}

// One device-local authority, shared by legacy and modern HTTP handlers.
// No browser tokens or plaintext grants are written to a workstream journal.
// The key survives a Host restart; the Chrome extension remains the authority
// for tab ownership and origin checks. This is not a Runtime control token.
export function createBrowserSessionAuthority({keyFile}={}) {
  let key;
  const getKey=()=>{
    try { return key??=loadKey(keyFile); }
    catch (error) {
      throw Object.assign(new Error("Private browser session authority unavailable; repair the device-local key without granting another owner's tabs."), {code:"BROWSER_SESSION_AUTHORITY_UNAVAILABLE",cause:error});
    }
  };
  const sign=(nonce,scope="owl-native-browser-v1:")=>createHmac("sha256",getKey()).update(scope).update(nonce).digest("hex");
  return Object.freeze({
    issueWorkstream(ownerId) {
      if (!/^owl-workstream:[0-9a-f-]{36}$/.test(ownerId)) throw Error("WORKSTREAM_CAPABILITY_ID_INVALID");
      return ownerId+"."+sign(ownerId,"owl-workstream-capability-v1:");
    },
    resolveWorkstream(handle) {
      const match=/^(owl-workstream:[0-9a-f-]{36})\.([a-f0-9]{64})$/.exec(handle);
      if(!match || !timingSafeEqual(Buffer.from(match[2],"hex"),Buffer.from(sign(match[1],"owl-workstream-capability-v1:"),"hex")))
        throw Object.assign(new Error("Invalid private workstream capability. Retain the original workstream_token."),{code:"WORKSTREAM_CAPABILITY_INVALID"});
      return match[1];
    },
    issue() {
      const nonce=randomBytes(32).toString("hex");
      return "v1."+nonce+"."+sign(nonce);
    },
    resolve(token) {
      if (typeof token!=="string" || !tokenPattern.test(token)) throw invalidToken();
      const [,nonce,signature]=token.split(".");
      if (!timingSafeEqual(Buffer.from(signature,"hex"),Buffer.from(sign(nonce),"hex"))) throw invalidToken();
      return "owl-browser:"+createHash("sha256").update("owl-native-browser-v1:").update(token).digest("hex");
    },
  });
}
export const browserSessionTokenPattern=tokenPattern;
const compat = new Set(["browser_open","browser_list_tabs","browser_use_tab","browser_close","browser_snapshot","browser_click","browser_type","browser_screenshot"]);
export function isBrowserSessionTool(name) {
  return name.startsWith("browser_agent_") || compat.has(name);
}
