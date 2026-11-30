-- No provider enabled by default. Limits must be verified out of band.
create table public.taxi_v56_quota_policy (
 provider text primary key,
 enabled boolean not null default false,
 minute_limit integer not null check (minute_limit > 0),
 day_limit integer not null check (day_limit > 0),
 verified_until timestamptz not null
);
create table public.taxi_v56_quota_usage (
 provider text not null references public.taxi_v56_quota_policy(provider),
 bucket_kind text not null check (bucket_kind in ('minute','day')),
 bucket_start timestamptz not null,
 used integer not null check (used >= 0),
 primary key(provider,bucket_kind,bucket_start)
);
alter table public.taxi_v56_quota_policy enable row level security;
alter table public.taxi_v56_quota_usage enable row level security;
revoke all on public.taxi_v56_quota_policy, public.taxi_v56_quota_usage from public, anon, authenticated;
create function public.taxi_v56_reserve(p_provider text) returns boolean
language plpgsql security definer set search_path = '' as $$
declare
 p public.taxi_v56_quota_policy%rowtype;
 t timestamptz := clock_timestamp();
 m timestamptz;
 d timestamptz;
 mu integer;
 du integer;
begin
 select * into p from public.taxi_v56_quota_policy where provider=p_provider for update;
 if not found or not p.enabled or p.verified_until <= t then return false; end if;
 m := date_trunc('minute',t,'UTC');
 d := date_trunc('day',t,'UTC');
 select used into mu from public.taxi_v56_quota_usage where provider=p_provider and bucket_kind='minute' and bucket_start=m;
 select used into du from public.taxi_v56_quota_usage where provider=p_provider and bucket_kind='day' and bucket_start=d;
 if coalesce(mu,0)>=p.minute_limit or coalesce(du,0)>=p.day_limit then return false; end if;
 insert into public.taxi_v56_quota_usage(provider,bucket_kind,bucket_start,used)
 values(p_provider,'minute',m,1),(p_provider,'day',d,1)
 on conflict(provider,bucket_kind,bucket_start) do update set used=taxi_v56_quota_usage.used+1;
 return true;
end;
$$;
revoke all on function public.taxi_v56_reserve(text) from public, anon, authenticated;
grant execute on function public.taxi_v56_reserve(text) to service_role;
