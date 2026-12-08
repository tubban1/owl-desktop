// Identity comes from the *running service worker*, not the installed file
// path or a version number copied from the extension management page.
async function update(action="status"){
  const s=await chrome.runtime.sendMessage({type:action})
    .catch(e=>({connected:false,lastError:e.message}));
  document.querySelector("#state").textContent=s?.connected
    ?"Connected to OWL Desktop"
    :"Not connected: "+(s?.lastError||"Install native host with OWL Desktop");
  const manifestVersion=chrome.runtime.getManifest().version;
  const valid= s?.buildVerified===true &&
    s?.version===manifestVersion &&
    s?.build?.version===manifestVersion &&
    /^[a-f0-9]{40}$/.test(s?.build?.commit||"") &&
    /^[a-f0-9]{64}$/.test(s?.build?.fingerprint||"");
  document.querySelector("#build").textContent=valid
    ? "Extension "+manifestVersion+" · Commit "+s.build.commit.slice(0,12)+
      " · Build "+s.build.fingerprint.slice(0,12)
    : "Extension "+manifestVersion+" · Build identity unverified. Rebuild and reload extension.";
}
document.querySelector("#connect").onclick=()=>update("connect");
update();
