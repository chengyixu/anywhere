import{readFile}from'node:fs/promises';
const values={};for(const line of(await readFile('/opt/anywhere/private/core.env','utf8')).split('\n')){if(!line||line.startsWith('#'))continue;const i=line.indexOf('=');values[line.slice(0,i)]=line.slice(i+1).replace(/\r$/,'');}
const inference=values.MAGPIE_API_URL?.replace(/\/v1\/?$/,'');const admin=values.MAGPIE_ADMIN_URL?.replace(/\/$/,'');
if(!inference||!admin){console.error('MAGPIE_API_URL and MAGPIE_ADMIN_URL are required');process.exit(2);}
for(const [label,url,headers]of[
 ['models',`${inference}/models`,{Authorization:`Bearer ${values.MAGPIE_API_KEY}`}],
 ['history',`${admin}/api/sessions?limit=5000`,{Cookie:`${values.MAGPIE_ADMIN_COOKIE_NAME}=${values.MAGPIE_ADMIN_KEY}`}],
]){const r=await fetch(url,{headers,redirect:'error',signal:AbortSignal.timeout(20000)});let data;try{data=await r.json();}catch{}console.log(JSON.stringify({label,status:r.status,models:data?.data?.length,sessions:data?.sessions?.length}));if(!r.ok)process.exitCode=1;}
