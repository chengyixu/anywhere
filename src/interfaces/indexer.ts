import type {AnywhereService} from '../application/service.js';

/** Separate owned loop: slow inference never delays run claims or social intake/delivery. */
export function startIndexSupervisor(service:Pick<AnywhereService,'indexPending'>,options:{intervalMs?:number;onError?:(error:unknown)=>void}={}){
 const interval=options.intervalMs??1000;if(!Number.isSafeInteger(interval)||interval<1)throw new Error('Index interval must be positive');
 const controller=new AbortController();let wake:(()=>void)|undefined;
 const onError=options.onError??(()=>console.error('Anywhere indexing operation failed'));
 const done=(async()=>{while(!controller.signal.aborted){
   try{await service.indexPending(1,controller.signal);}catch(error){if(!controller.signal.aborted)onError(error);}
   if(controller.signal.aborted)break;
   await new Promise<void>(resolve=>{const timer=setTimeout(()=>{wake=undefined;resolve();},interval);wake=()=>{clearTimeout(timer);wake=undefined;resolve();};});
 }})();
 return{done,async stop(){controller.abort();wake?.();await done;}};
}
