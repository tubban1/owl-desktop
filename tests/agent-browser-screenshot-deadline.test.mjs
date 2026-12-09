import {describe,it,expect,vi,afterEach} from "vitest";
import {captureOwnedScreenshot} from "../chrome-agent-native/command-watchdog.mjs";
afterEach(()=>vi.useRealTimers());
const fixture=()=>{
 const chrome={debugger:{attach:vi.fn(async()=>{}),detach:vi.fn(async()=>{}),
  sendCommand:vi.fn(async()=>({data:"jpeg"}))}};
 return {chrome,verify:vi.fn(async()=>{})};
};
describe("owned screenshot phase deadlines",()=>{
 it("returns only after detach and revalidation",async()=>{
  const {chrome,verify}=fixture();
  const r=await captureOwnedScreenshot(chrome,17,verify);
  expect(r).toMatchObject({pageId:17,captureAttempts:1,image:{data:"jpeg"}});
  expect(verify).toHaveBeenCalledTimes(2);
  expect(chrome.debugger.detach).toHaveBeenCalledWith({tabId:17});
 });
 it("retries capture once after confirmed detach, never before",async()=>{
  vi.useFakeTimers();const {chrome,verify}=fixture();
  chrome.debugger.sendCommand.mockImplementationOnce(()=>new Promise(()=>{}));
  const result=captureOwnedScreenshot(chrome,17,verify);
  await vi.advanceTimersByTimeAsync(4_001);
  await expect(result).resolves.toMatchObject({captureAttempts:2});
  expect(chrome.debugger.attach).toHaveBeenCalledTimes(2);
  expect(chrome.debugger.detach.mock.invocationCallOrder[0]).toBeLessThan(chrome.debugger.attach.mock.invocationCallOrder[1]);
  expect(verify).toHaveBeenCalledTimes(3);
 });
 it("does not detach or retry uncertain attach",async()=>{
  vi.useFakeTimers();const {chrome,verify}=fixture();
  chrome.debugger.attach.mockImplementation(()=>new Promise(()=>{}));
  const result=captureOwnedScreenshot(chrome,17,verify);
  const check=expect(result).rejects.toMatchObject({code:"AGENT_NATIVE_COMMAND_STALLED",message:"AGENT_NATIVE_COMMAND_STALLED: screenshot.attach"});
  await vi.advanceTimersByTimeAsync(1_501);await check;
  expect(chrome.debugger.detach).not.toHaveBeenCalled();
  expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
 });
 it("does not return or retry if detach cannot be confirmed",async()=>{
  const {chrome,verify}=fixture();
  chrome.debugger.detach.mockRejectedValue(Error("detach failed"));
  await expect(captureOwnedScreenshot(chrome,17,verify)).rejects.toThrow("screenshot.detach");
  expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
 });
 it("discards pixels if authorization or the exact tab changes",async()=>{
  const {chrome,verify}=fixture();verify.mockResolvedValueOnce().mockRejectedValueOnce(Error("SCREENSHOT_TAB_CHANGED"));
  await expect(captureOwnedScreenshot(chrome,17,verify)).rejects.toThrow("SCREENSHOT_TAB_CHANGED");
  expect(chrome.debugger.detach).toHaveBeenCalledTimes(1);
 });
 it("stops after two capture timeouts without leaking the debugger",async()=>{
  vi.useFakeTimers();const {chrome,verify}=fixture();
  chrome.debugger.sendCommand.mockImplementation(()=>new Promise(()=>{}));
  const result=captureOwnedScreenshot(chrome,17,verify);
  const check=expect(result).rejects.toMatchObject({code:"SCREENSHOT_CAPTURE_TIMEOUT"});
  await vi.advanceTimersByTimeAsync(8_001);await check;
  expect(chrome.debugger.attach).toHaveBeenCalledTimes(2);
  expect(chrome.debugger.detach).toHaveBeenCalledTimes(2);
 });
 it("does not retry after the original authorization changes",async()=>{
  vi.useFakeTimers();const {chrome,verify}=fixture();
  chrome.debugger.sendCommand.mockImplementationOnce(()=>new Promise(()=>{}));
  verify.mockResolvedValueOnce().mockRejectedValueOnce(Error("SCREENSHOT_TAB_CHANGED"));
  const result=captureOwnedScreenshot(chrome,17,verify);
  const check=expect(result).rejects.toThrow("SCREENSHOT_TAB_CHANGED");
  await vi.advanceTimersByTimeAsync(4_001);await check;
  expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
  expect(chrome.debugger.detach).toHaveBeenCalledTimes(1);
 });
 it("does not replay an ordinary Chrome API failure",async()=>{
  const {chrome,verify}=fixture();chrome.debugger.sendCommand.mockRejectedValue(Error("Target closed"));
  await expect(captureOwnedScreenshot(chrome,17,verify)).rejects.toThrow("Target closed");
  expect(chrome.debugger.attach).toHaveBeenCalledTimes(1);
  expect(chrome.debugger.detach).toHaveBeenCalledTimes(1);
 });
});
