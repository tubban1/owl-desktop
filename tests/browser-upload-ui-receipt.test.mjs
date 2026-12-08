import {describe,it,expect} from "vitest";
import {awaitAgentUploadUiReceipt} from "../chrome-agent-native/file-inputs.mjs";

describe("delayed upload UI receipts",()=>{
  it("accepts only a confirmed same-origin page receipt",async()=>{
    let checks=0;
    const confirmed=await awaitAgentUploadUiReceipt(async()=>++checks>=3);
    expect(confirmed).toBe(true);
    expect(checks).toBe(3);
  });
  it("does not turn absent page feedback into an upload success",async()=>{
    let checks=0;
    expect(await awaitAgentUploadUiReceipt(async()=>{
      checks++;
      return false;
    })).toBe(false);
    expect(checks).toBe(4);
  });
  it("propagates origin change instead of retrying into another page",async()=>{
    await expect(awaitAgentUploadUiReceipt(async()=>{
      throw new Error("UPLOAD_ORIGIN_CHANGED");
    })).rejects.toThrow("UPLOAD_ORIGIN_CHANGED");
  });
});
