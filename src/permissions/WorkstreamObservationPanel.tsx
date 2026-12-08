import {useEffect,useState} from "react";

type Candidate={id:string;label:string;kind:string;status:string;updatedAt:string};
export function WorkstreamObservationPanel(){
  const [rows,setRows]=useState<Candidate[]>([]);
  const [observer,setObserver]=useState("");
  const [targets,setTargets]=useState<string[]>([]);
  const [message,setMessage]=useState("");
  const [busy,setBusy]=useState(false);
  const load=async()=>{try{
    setRows(await window.owlDesktop.listObservationWorkstreams());
    setMessage("");
  }catch{setRows([]);setMessage("Signed account lease and compatible Runtime required.");}};
  useEffect(()=>{void load();},[]);
  const run=async(revoke:boolean)=>{
    setBusy(true);try{
      if(revoke){const r=await window.owlDesktop.revokeObservation(observer);setMessage(r.revoked?"Observation revoked.":"No grant found.");}
      else {const r=await window.owlDesktop.grantObservation(observer,targets);setMessage(r.authorized?"Read-only observation authorized for one hour.":"Not authorized.");}
    }catch(e){setMessage(e instanceof Error?e.message:"Observation unavailable.");}
    finally{setBusy(false);}
  };
  return <section className="panel settings-panel">
    <div className="panel-heading"><div><span className="eyebrow">OBSERVABILITY</span><h3>Local workstream observation</h3></div><button className="secondary" disabled={busy} onClick={()=>void load()}>Refresh</button></div>
    <p className="panel-help">Grant selected workstreams one hour of redacted read-only observation. No execution or transfer permission. Only workstreams bound to the current verified account are listed.</p>
    <label>Observer <select value={observer} onChange={e=>{setObserver(e.target.value);setTargets([]);}}><option value="">Select observer</option>{rows.map(r=><option key={r.id} value={r.id}>{r.label} · {r.kind} · {r.id.slice(-8)}</option>)}</select></label>
    {observer&&<div><p>Allow observation of:</p>{rows.filter(r=>r.id!==observer).map(r=><label key={r.id} style={{display:"block"}}><input type="checkbox" checked={targets.includes(r.id)} onChange={e=>setTargets(old=>e.target.checked?[...old,r.id]:old.filter(id=>id!==r.id))}/>{r.label} · {r.kind} · {r.status} · {r.id.slice(-8)}</label>)}</div>}
    <button disabled={busy||!observer||!targets.length} onClick={()=>void run(false)}>Authorize read-only observation</button>
    <button className="secondary" disabled={busy||!observer} onClick={()=>void run(true)}>Revoke observer grant</button>
    {message&&<p role="status">{message}</p>}
  </section>;
}
