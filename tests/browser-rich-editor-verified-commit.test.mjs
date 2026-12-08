import {describe,it,expect} from "vitest";
import {awaitVerifiedAgentRichEditorCommit} from
  "../chrome-agent-native/rich-editor.mjs";

describe("bounded rich-editor post-input verification",()=>{
  it("waits for a delayed framework commit before reporting DOM success",async()=>{
    let checks=0;
    const result=await awaitVerifiedAgentRichEditorCommit(async()=>{
      checks++;
      return {domVerified:checks>=3,websitePersisted:false};
    });
    expect(result).toMatchObject({domVerified:true,websitePersisted:false});
    expect(checks).toBe(3);
  });
  it("does not invent success if the site DOM never matches",async()=>{
    let checks=0;
    await expect(awaitVerifiedAgentRichEditorCommit(async()=>{
      checks++;
      return {domVerified:false};
    })).rejects.toThrow("EDITOR_FRAMEWORK_UPDATE_NOT_CONFIRMED");
    expect(checks).toBe(4);
  });
  it("fails closed on stale/forbidden editor while waiting",async()=>{
    await expect(awaitVerifiedAgentRichEditorCommit(async()=>
      ({error:"AGENT_SNAPSHOT_STALE"}))).rejects.toThrow("AGENT_SNAPSHOT_STALE");
  });
});
