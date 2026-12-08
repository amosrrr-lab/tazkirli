import { importEvents } from './calendar.mjs';

const allowedOrigin = 'https://amosrrr-lab.github.io';
const url = Deno.env.get('SUPABASE_URL');
const serverKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
const publicKey = Deno.env.get('SUPABASE_ANON_KEY');
const noCache = {'Cache-Control':'no-store','Content-Type':'application/json'};
const cors = {
  'Access-Control-Allow-Origin':allowedOrigin,
  'Access-Control-Allow-Methods':'POST, OPTIONS',
  'Access-Control-Allow-Headers':'authorization, apikey, content-type',
  'Vary':'Origin'
};
const respond = (body,status=200) => new Response(JSON.stringify(body),{
  status,headers:{...noCache,...cors}
});

export function googleFeed(raw) {
  if (typeof raw !== 'string' || raw.length > 1200) return null;
  try {
    const candidate = new URL(raw.trim());
    if (candidate.origin !== 'https://calendar.google.com' || candidate.username ||
        candidate.password || candidate.search || candidate.hash) return null;
    if (!/^\/calendar\/ical\/[^/\\]+\/private-[A-Za-z0-9_-]{8,128}\/basic\.ics$/.test(candidate.pathname)) return null;
    return candidate.href;
  } catch {
    return null;
  }
}
async function rpc(name, body) {
  const result = await fetch(url+'/rest/v1/rpc/'+name,{
    method:'POST',
    headers:{'Content-Type':'application/json',apikey:serverKey,Authorization:'Bearer '+serverKey},
    body:JSON.stringify(body),
    signal:AbortSignal.timeout(8000)
  });
  if (!result.ok) throw Error('Calendar data operation failed');
  return result.json();
}
async function readLimited(response, maximum) {
  const reader = response.body?.getReader();
  if (!reader) throw Error('Empty calendar');
  let length = 0;
  const decoder = new TextDecoder();
  const pieces = [];
  try {
    for (;;) {
      const {done,value} = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maximum) throw Error('Calendar exceeds size limit');
      pieces.push(decoder.decode(value,{stream:true}));
    }
    pieces.push(decoder.decode());
    return pieces.join('');
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}
async function loadCalendar(feed) {
  const accepted = googleFeed(feed);
  if (!accepted) throw Error('Not a Google private feed');
  const response = await fetch(accepted,{redirect:'error',signal:AbortSignal.timeout(9000)});
  if (!response.ok || Number(response.headers.get('Content-Length')) > 3_000_000) {
    throw Error('Google calendar fetch failed');
  }
  return importEvents(await readLimited(response,3_000_000));
}

function task(owner, action, parameters = {}) {
  return rpc('tazkirli_calendar_source',{p_user:owner,p_action:action,...parameters});
}
async function finish(owner, slot, feedUrl, revision) {
  const events = await loadCalendar(feedUrl);
  return task(owner,'finish',{p_slot:slot,p_revision:revision,p_events:events});
}
async function runWorker(key) {
  if (!/^[a-f0-9]{64}$/.test(key)) return respond({message:'Unauthorized'},401);
  const jobs = await rpc('tazkirli_claim_calendar_batch',{p_key:key});
  if (!Array.isArray(jobs)) return respond({message:'Unauthorized'},401);
  let failed = 0;
  for (let offset=0; offset<jobs.length; offset+=4) {
    const results = await Promise.allSettled(jobs.slice(offset,offset+4).map(job =>
      finish(job.owner_id,job.slot,job.feed_url,job.revision)));
    failed += results.filter(result => result.status === 'rejected').length;
  }
  return respond({claimed:jobs.length,failed});
}
async function ownerFromAuth(auth) {
  if (!auth?.startsWith('Bearer ')) return null;
  const result = await fetch(url+'/auth/v1/user',{
    headers:{apikey:publicKey,Authorization:auth},signal:AbortSignal.timeout(6000)
  });
  if (result.status === 401 || result.status === 403) return null;
  if (!result.ok) throw Error('Authentication service unavailable');
  return (await result.json()).id ?? null;
}
Deno.serve(async request => {
  const origin = request.headers.get('Origin');
  if (origin && origin !== allowedOrigin) return respond({message:'Origin not allowed'},403);
  if (request.method === 'OPTIONS') return new Response(null,{status:204,headers:cors});
  if (request.method !== 'POST') return respond({message:'Method not allowed'},405);
  if (!serverKey || !publicKey || !url) return respond({message:'שירות היומן עדיין לא זמין'},503);
  try {
    const workerKey = request.headers.get('X-Calendar-Worker');
    if (workerKey) return await runWorker(workerKey);
    const owner = await ownerFromAuth(request.headers.get('Authorization'));
    if (!owner) return respond({message:'יש להתחבר לחשבון המשפחתי'},401);
    const payload = await request.json().catch(() => null);
    if (!payload || typeof payload !== 'object') return respond({message:'פרטי החיבור אינם תקינים'},400);
    const {action,feedUrl,label,slot} = payload;
    if (action === 'status') return respond(await task(owner,'status'));
    if (action === 'disconnect' && (slot === 1 || slot === 2)) {
      return respond(await task(owner,'disconnect',{p_slot:slot}));
    }
    if (action === 'connect') {
      const feed = googleFeed(feedUrl);
      if (!feed) return respond({message:'יש להדביק את הכתובת הסודית בפורמט iCal מיומן Google'},400);
      const name = typeof label === 'string' ? label.trim() : '';
      if (!name || name.length > 40) return respond({message:'יש להזין שם ליומן'},400);
      let events;
      try { events = await loadCalendar(feed); }
      catch { return respond({message:'לא הצלחנו לקרוא את היומן. בדקו שהקישור הסודי עדיין פעיל.'},422); }
      const status = await task(owner,'add',{p_url:feed,p_label:name,p_events:events});
      if (status.error === 'duplicate') return respond({message:'היומן הזה כבר מחובר'},409);
      if (status.error === 'limit') return respond({message:'אפשר לחבר עד שני יומנים'},409);
      return respond(status);
    }
    if (action === 'refresh') {
      const {calendars} = await task(owner,'status');
      const results = await Promise.allSettled(calendars.map(async ({slot}) => {
        const claimed = await task(owner,'claim',{p_slot:slot,p_force:true});
        if (!claimed.claimed) return false;
        await finish(owner,slot,claimed.feedUrl,claimed.revision);
        return true;
      }));
      return respond({...await task(owner,'status'),
        refreshed:results.filter(result => result.status === 'fulfilled' && result.value).length,
        failed:results.filter(result => result.status === 'rejected').length});
    }
    return respond({message:'פעולת יומן לא מוכרת'},400);
  } catch {
    return respond({message:'שירות היומן לא זמין כרגע'},503);
  }
});
