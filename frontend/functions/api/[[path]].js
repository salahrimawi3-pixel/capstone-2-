// Same-origin bridge for the production Pages application. Safari can otherwise
// block third-party cookies on onrender.com when the app is served on pages.dev.
const DEFAULT_BACKEND='https://capstone-2-be-2.onrender.com';
const jsonError=(message,status)=>Response.json({message},{status,headers:{'Cache-Control':'no-store'}});
const methods=new Set(['GET','HEAD','POST','PATCH','DELETE','OPTIONS']);
export async function proxyApi(request, env={}, transport=fetch) {
  const url=new URL(request.url);
  if(!url.pathname.startsWith('/api/')||!methods.has(request.method))return jsonError('API endpoint not found.',404);
  const origin=request.headers.get('Origin');
  if((origin && origin!==url.origin)||(!['GET','HEAD','OPTIONS'].includes(request.method)&&origin!==url.origin))return jsonError('Request origin is not allowed.',403);
  if(request.method==='OPTIONS')return new Response(null,{status:204,headers:{'Cache-Control':'no-store'}});
  let backend;
  try {
    backend=new URL(env.SMARTROUTE_BACKEND_ORIGIN||DEFAULT_BACKEND);
    if(backend.protocol!=='https:'||backend.username||backend.password||backend.pathname!=='/'||backend.search||backend.hash)throw new Error();
  }catch{return jsonError('Backend origin is not configured correctly.',503);}
  // Construct a fixed upstream origin; path/query can never choose another host.
  backend.pathname=url.pathname;backend.search=url.search;
  const headers=new Headers();
  for(const name of ['accept','content-type','origin','sec-fetch-site']) {
    const value=request.headers.get(name);if(value)headers.set(name,value);
  }
  // Do not leak unrelated frontend cookies to the upstream service.
  const cookie=(request.headers.get('cookie')||'').split(';').map(c=>c.trim()).find(c=>c.startsWith('smartroute.sid='));
  if(cookie)headers.set('cookie',cookie);
  try{
    const upstream=await transport(backend.toString(),{
      method:request.method,headers,body:['GET','HEAD'].includes(request.method)?undefined:request.body,
      redirect:'manual',cache:'no-store',
    });
    if(upstream.status>=300&&upstream.status<400)return jsonError('Unexpected API redirect.',502);
    const responseHeaders=new Headers({'Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
    const type=upstream.headers.get('content-type');if(type)responseHeaders.set('Content-Type',type);
    const cookies=typeof upstream.headers.getAll==='function'?upstream.headers.getAll('Set-Cookie'):
      typeof upstream.headers.getSetCookie==='function'?upstream.headers.getSetCookie():[upstream.headers.get('Set-Cookie')].filter(Boolean);
    for(const value of cookies)if(value.startsWith('smartroute.sid=')){
      // Keep the session host-only and first-party; preserve expiration/logout.
      const safe=value.replace(/;\s*Domain=[^;]*/gi,'').replace(/;\s*SameSite=[^;]*/gi,'')+'; SameSite=Lax';
      responseHeaders.append('Set-Cookie',safe);
    }
    return new Response(upstream.body,{status:upstream.status,headers:responseHeaders});
  }catch{return jsonError('Backend is unavailable. Please retry shortly.',502);}
}
export function onRequest({request,env}){return proxyApi(request,env);}
