import {describe,it,expect} from "vitest";
import {browserReleaseAlignment} from "../scripts/lib/agent-browser-release-state.mjs";
const expected={version:"0.4.25",commit:"a".repeat(40),fingerprint:"b".repeat(64)};
const live={version:expected.version,buildVerified:true,build:{...expected}};
describe("live extension release alignment",()=>{
 it("does not confuse connection or installed files with a loaded worker",()=>{
   expect(browserReleaseAlignment(expected,{connected:true}).status).toBe("live-worker-unverified");
   expect(browserReleaseAlignment(expected,{version:"0.4.21"}).status).toBe("extension-version-drift");
   expect(browserReleaseAlignment(expected,{version:expected.version,buildVerified:false}).status).toBe("live-build-unverified");
 });
 it("requires running build fingerprint and commit rather than version alone",()=>{
   expect(browserReleaseAlignment(expected,{...live,build:{...expected,fingerprint:"c".repeat(64)}}).status).toBe("extension-content-drift");
   expect(browserReleaseAlignment(expected,{...live,build:{...expected,commit:"c".repeat(40)}})).toMatchObject({status:"extension-source-match-release-stamp-drift",ready:true,exactReleaseStamp:false});
   expect(browserReleaseAlignment(expected,live)).toMatchObject({status:"aligned",ready:true});
   expect(browserReleaseAlignment(null,live).ready).toBe(false);
 });
});
