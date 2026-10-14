export interface MaintenanceJobs { refreshArchive():Promise<void>;index():Promise<void>;socials():Promise<void>; }
export function startMaintenance(jobs:MaintenanceJobs,options:{intervalMs?:number;onError?:(error:unknown)=>void}={}){
 const interval=options.intervalMs??5000;if(!Number.isSafeInteger(interval)||interval<1)throw new Error('Maintenance interval must be positive');
 let stopped=false;let wake:(()=>void)|undefined;const onError=options.onError??(()=>console.error('Anywhere maintenance operation failed'));
 const done=(async()=>{while(!stopped){for(const job of [()=>jobs.refreshArchive(),()=>jobs.index(),()=>jobs.socials()]){if(stopped)break;try{await job();}catch(error){onError(error);}}if(!stopped)await new Promise<void>(resolve=>{const timer=setTimeout(()=>{wake=undefined;resolve();},interval);wake=()=>{clearTimeout(timer);wake=undefined;resolve();};});}})();
 return {done,async stop(){stopped=true;wake?.();await done;}};
}
