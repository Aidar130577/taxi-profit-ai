// No user data, no arbitrary prompt, no model fallback outside allowlist.
export const probeModels = ["gemini-3.5-flash-lite", "gemini-2.5-flash-lite", "gemini-flash-latest"] as const;
export type ProbeModel = typeof probeModels[number];
export type ProbeResult = { model:string; status:number; elapsedMs:number; valid:boolean };
export function isProbeModel(value: unknown): value is ProbeModel {
  return probeModels.some(model => model === value);
}
export async function probeGemini(model:ProbeModel, signal:AbortSignal, reserve:()=>Promise<boolean>):Promise<ProbeResult> {
  const start=performance.now();
  const result=(status:number,valid=false)=>({model,status,valid,elapsedMs:Math.round(performance.now()-start)});
  if(!isProbeModel(model)) return result(400);
  // Operator must independently verify project billing and free quota for this exact model.
  if(Deno.env.get("GEMINI_FREE_ONLY_VERIFIED")!=="true" || Deno.env.get("GEMINI_BILLING_DISABLED_VERIFIED")!=="true") return result(412);
  const key=Deno.env.get("GEMINI_API_KEY");
  if(!key) return result(503);
  try {
    if(signal.aborted || !await reserve() || signal.aborted) return result(429);
    const response=await fetch("https://generativelanguage.googleapis.com/v1beta/models/"+model+":generateContent",{
      method:"POST",signal,redirect:"error",headers:{"x-goog-api-key":key,"Content-Type":"application/json"},
      body:JSON.stringify({contents:[{parts:[{text:"Return exactly OK"}]}],generationConfig:{temperature:0,maxOutputTokens:16}})
    });
    if(!response.ok) { await response.body?.cancel(); return result(response.status); }
    const reader=response.body?.getReader();
    if(!reader) return result(502);
    const cancel=()=>void reader.cancel().catch(()=>{});
    signal.addEventListener("abort",cancel,{once:true});
    let raw="", bytes=0;
    const decoder=new TextDecoder("utf-8",{fatal:true});
    try {
      signal.throwIfAborted();
      while(true){
        const {done,value}=await reader.read();
        signal.throwIfAborted();
        if(done) break;
        bytes+=value.byteLength;
        if(bytes>65536) return result(502);
        raw+=decoder.decode(value,{stream:true});
      }
      raw+=decoder.decode();
    } finally {
      signal.removeEventListener("abort",cancel);
      cancel();
    }
    signal.throwIfAborted();
    const body=JSON.parse(raw);
    const answer=body?.candidates?.[0]?.content?.parts?.map((p:{text?:string})=>p.text??"").join("").trim();
    return result(response.status,answer==="OK"&&!signal.aborted);
  } catch { return result(signal.aborted?408:502); }
}
