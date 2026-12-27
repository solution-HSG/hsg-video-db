-- 직원용 비밀번호를 서버에서 확인하고, DB는 서버 함수(api)를 거쳐서만 읽게 잠금
create or replace function public.docs_ver(p_cols text[])
returns table(col text, ver text) language sql stable security definer set search_path = public as $$
  select d.col, coalesce(max(d.updated_at)::text, '') || '|' || count(*)::text
  from docs d where d.col = any(p_cols) group by d.col
$$;
revoke all on function public.docs_ver(text[]) from public, anon, authenticated;
grant execute on function public.docs_ver(text[]) to service_role;
-- (사이트 전환 확인 후 실행) 누구나 읽기 정책 삭제 + 실시간 알림 끄기
-- drop policy if exists "anyone can read" on public.docs;
-- alter publication supabase_realtime drop table public.docs;
