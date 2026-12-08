alter table tazkirli_private.calendar_connections
  add column slot smallint not null default 1 check (slot in (1,2)),
  add column label text not null default 'יומן Google';
alter table tazkirli_private.calendar_connections
  drop constraint calendar_connections_pkey,
  add primary key (owner_id,slot);
alter table public.fridge_calendar_events
  add column slot smallint not null default 1,
  add column description text check (char_length(description) <= 4000),
  drop constraint fridge_calendar_events_pkey,
  add primary key (owner_id,slot,external_id);

create function public.tazkirli_calendar_source(
  p_user uuid, p_action text, p_slot smallint default 1, p_url text default null,
  p_label text default null, p_revision uuid default null, p_events jsonb default '[]',
  p_force boolean default false
) returns jsonb language plpgsql security invoker set search_path = '' as $function$
declare
  link tazkirli_private.calendar_connections%rowtype;
  picked smallint := p_slot;
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(p_user::text,79));
  if p_action = 'add' then
    if exists(select 1 from tazkirli_private.calendar_connections
      where owner_id = p_user and feed_url = p_url) then
      return jsonb_build_object('error','duplicate');
    end if;
    select n::smallint into picked from pg_catalog.generate_series(1,2) as n
    where not exists(select 1 from tazkirli_private.calendar_connections
      where owner_id = p_user and slot = n) order by n limit 1;
    if picked is null then return jsonb_build_object('error','limit'); end if;
  end if;
  if p_action <> 'status' and (picked is null or picked not in (1,2)) then
    raise exception 'Invalid calendar slot' using errcode = '22023';
  end if;

  if p_action = 'claim' then
    update tazkirli_private.calendar_connections
    set revision = pg_catalog.gen_random_uuid(), last_attempt = now()
    where owner_id = p_user and slot = picked
      and last_attempt <= now() - (case when p_force then interval '30 seconds' else interval '5 minutes' end)
    returning * into link;
    return jsonb_build_object('claimed',found,'feedUrl',link.feed_url,'revision',link.revision);
  elsif p_action = 'disconnect' then
    delete from tazkirli_private.calendar_connections where owner_id = p_user and slot = picked;
    delete from public.fridge_calendar_events where owner_id = p_user and slot = picked;
  elsif p_action in ('add','connect','finish') then
    if p_action = 'finish' then
      update tazkirli_private.calendar_connections set last_sync = now()
      where owner_id = p_user and slot = picked and revision = p_revision;
      if not found then return jsonb_build_object('stale',true); end if;
    elsif p_url is not null then
      if exists(select 1 from tazkirli_private.calendar_connections
        where owner_id = p_user and slot <> picked and feed_url = p_url) then
        return jsonb_build_object('error','duplicate');
      end if;
      if p_action = 'add' and (p_label is null or char_length(btrim(p_label)) not between 1 and 40) then
        raise exception 'Invalid calendar label' using errcode = '22023';
      end if;
      insert into tazkirli_private.calendar_connections as c (owner_id,slot,feed_url,label)
      values (p_user,picked,p_url,coalesce(p_label,'יומן Google'))
      on conflict (owner_id,slot) do update set feed_url=excluded.feed_url, revision=excluded.revision,
        label=coalesce(p_label,c.label), last_attempt=excluded.last_attempt,last_sync=excluded.last_sync;
    else
      raise exception 'Missing calendar URL' using errcode='22023';
    end if;
    if jsonb_typeof(p_events) <> 'array' or jsonb_array_length(p_events) > 400 then
      raise exception 'Invalid list of calendar events' using errcode='22023';
    end if;
    delete from public.fridge_calendar_events where owner_id=p_user and slot=picked;
    insert into public.fridge_calendar_events(owner_id,slot,external_id,title,event_date,event_time,description)
      select p_user,picked,id,title,date,time,description
      from jsonb_to_recordset(p_events) as event(id text,title text,date date,time time,description text);
  elsif p_action <> 'status' then
    raise exception 'Unsupported calendar action' using errcode='22023';
  end if;
  return (
    select jsonb_build_object('calendars',coalesce(jsonb_agg(jsonb_build_object(
      'slot',slot,'label',label,'lastSync',last_sync) order by slot),'[]'::jsonb))
    from tazkirli_private.calendar_connections where owner_id = p_user
  );
end;
$function$;
revoke all on function public.tazkirli_calendar_source(uuid,text,smallint,text,text,uuid,jsonb,boolean) from public, anon, authenticated;
grant execute on function public.tazkirli_calendar_source(uuid,text,smallint,text,text,uuid,jsonb,boolean) to service_role;

-- Older boards use slot one until they reload.
create or replace function public.tazkirli_calendar_task(
  p_user uuid, p_action text, p_url text default null, p_revision uuid default null, p_events jsonb default '[]'
) returns jsonb language plpgsql security invoker set search_path = '' as $function$
declare
  result jsonb;
  primary_link record;
begin
  result := public.tazkirli_calendar_source(p_user,p_action,1::smallint,p_url,null,p_revision,p_events);
  select last_sync into primary_link from tazkirli_private.calendar_connections where owner_id=p_user and slot=1;
  if result ? 'error' then
    raise exception 'Could not update the primary calendar' using errcode='22023';
  end if;
  return result || jsonb_build_object('connected',found,'lastSync',primary_link.last_sync);
end;
$function$;

create index calendar_sync_due_idx on tazkirli_private.calendar_connections(last_attempt);
create extension if not exists pg_net;
create table tazkirli_private.calendar_worker_auth (
  singleton boolean primary key default true check (singleton),
  token_hash bytea not null
);
alter table tazkirli_private.calendar_worker_auth enable row level security;
revoke all on tazkirli_private.calendar_worker_auth from public, anon, authenticated;
grant select on tazkirli_private.calendar_worker_auth to service_role;

do $setup$
declare
  worker_token text;
begin
  select decrypted_secret into worker_token from vault.decrypted_secrets where name='tazkirli-calendar-worker';
  if worker_token is null then
    worker_token := replace(pg_catalog.gen_random_uuid()::text || pg_catalog.gen_random_uuid()::text,'-','');
    perform vault.create_secret(worker_token,'tazkirli-calendar-worker','Authorizes scheduled calendar refreshes');
  end if;
  insert into tazkirli_private.calendar_worker_auth(token_hash)
  values (pg_catalog.sha256(pg_catalog.convert_to(worker_token,'UTF8')));
end;
$setup$;

create function public.tazkirli_claim_calendar_batch(p_key text)
returns jsonb language plpgsql security invoker set search_path = '' as $function$
declare
  jobs jsonb;
begin
  if not exists(select 1 from tazkirli_private.calendar_worker_auth
    where token_hash=pg_catalog.sha256(pg_catalog.convert_to(p_key,'UTF8'))) then
    return null;
  end if;
  with due as (
    select owner_id,slot from tazkirli_private.calendar_connections
    where last_attempt <= now() - interval '5 minutes'
    order by last_attempt,owner_id,slot
    limit 8 for update skip locked
  ), claimed as (
    update tazkirli_private.calendar_connections c
    set last_attempt=now(),revision=pg_catalog.gen_random_uuid()
    from due d where (c.owner_id,c.slot)=(d.owner_id,d.slot)
    returning c.owner_id,c.slot,c.feed_url,c.revision
  )
  select coalesce(jsonb_agg(to_jsonb(claimed)),'[]'::jsonb) into jobs from claimed;
  return jobs;
end;
$function$;
revoke all on function public.tazkirli_claim_calendar_batch(text) from public, anon, authenticated;
grant execute on function public.tazkirli_claim_calendar_batch(text) to service_role;

select cron.schedule('tazkirli-refresh-google-calendars','* * * * *',$job$
  select net.http_post(
    url := 'https://kxzmjgpxibgqdkkuxcwc.supabase.co/functions/v1/google-calendars',
    headers := jsonb_build_object('Content-Type','application/json','X-Calendar-Worker',decrypted_secret),
    body := '{}'::jsonb,
    timeout_milliseconds := 25000
  )
  from vault.decrypted_secrets
  where name='tazkirli-calendar-worker'
    and exists(select 1 from tazkirli_private.calendar_connections where last_attempt <= now() - interval '5 minutes');
$job$);
