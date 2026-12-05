export type Provider<T> = {
  id: string;
  freeTierVerified: boolean;
  billingDisabled: boolean;
  privacyVerified: boolean;
  reserve: (signal: AbortSignal) => Promise<boolean>;
  run: (signal: AbortSignal) => Promise<T>;
  validate: (value: T) => boolean;
};
export type Outcome<T> = {ok:true; provider:string; value:T; elapsedMs:number} | {ok:false; code:"NO_VERIFIED_PROVIDER"; elapsedMs:number};
async function bounded<T>(fn:()=>Promise<T>, signal:AbortSignal):Promise<T> {
  if(signal.aborted) throw new Error("deadline");
  let abort!:()=>void;
  try {
    return await Promise.race([Promise.resolve().then(()=>{ signal.throwIfAborted(); return fn(); }),new Promise<T>((_,reject)=>{
      abort=()=>reject(new Error("deadline"));
      signal.addEventListener("abort",abort,{once:true});
      if(signal.aborted) abort();
    })]);
  } finally { if(abort) signal.removeEventListener("abort",abort); }
}
export async function dispatch<T>(providers:readonly Provider<T>[], deadline:number, parent?:AbortSignal):Promise<Outcome<T>> {
  const start=performance.now();
  for(const p of providers){
    const remaining=deadline-performance.now();
    if(remaining<=0 || parent?.aborted) break;
    if(!p.freeTierVerified || !p.billingDisabled || !p.privacyVerified) continue;
    const controller=new AbortController();
    const abort=()=>controller.abort();
    parent?.addEventListener("abort",abort,{once:true});
    if(parent?.aborted) abort();
    const timer=setTimeout(abort,Math.min(remaining, providers.length === 1 ? remaining : 900));
    try {
      if(!await bounded(()=>p.reserve(controller.signal),controller.signal)) continue;
      if(controller.signal.aborted || parent?.aborted || performance.now()>=deadline) continue;
      const value=await bounded(()=>p.run(controller.signal),controller.signal);
      if(!controller.signal.aborted && !parent?.aborted && performance.now()<deadline && p.validate(value) && !controller.signal.aborted && !parent?.aborted && performance.now()<deadline)
        return {ok:true,provider:p.id,value,elapsedMs:performance.now()-start};
    } catch { /* fail closed; never log payloads or credentials */ }
    finally { clearTimeout(timer); controller.abort(); parent?.removeEventListener("abort",abort); }
  }
  return {ok:false,code:"NO_VERIFIED_PROVIDER",elapsedMs:performance.now()-start};
}
