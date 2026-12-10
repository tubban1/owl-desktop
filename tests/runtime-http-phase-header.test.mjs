import {describe,it,expect} from "vitest";
import {parseRuntimeServerTiming} from "../electron/runtime-http-client.mjs";
describe("runtime response phase header allowlist",()=>{
 it("parses bounded numeric timing and discards unrecognized fields",()=>{
  expect(parseRuntimeServerTiming("owl-runtime-total;dur=40.25, owl-runtime-access;dur=1, owl-runtime-operation;dur=30, owl-runtime-replay-overhead;dur=6.5, secret;dur=7"))
   .toEqual({runtimeServerMs:40.25,runtimeAccessMs:1,runtimeOperationMs:30,runtimeReplayOverheadMs:6.5});
 });
 it("never emits absent, malformed, repeated or unreasonable values",()=>{
  expect(parseRuntimeServerTiming(null)).toEqual({});
  expect(parseRuntimeServerTiming("owl-runtime-total;dur=4, owl-runtime-total;dur=5, owl-runtime-access;dur=-1, owl-runtime-operation;dur=999999999999, owl-runtime-replay-scope;dur=NaN")).toEqual({runtimeServerMs:4});
  expect(parseRuntimeServerTiming("x".repeat(2049))).toEqual({});
 });
});
