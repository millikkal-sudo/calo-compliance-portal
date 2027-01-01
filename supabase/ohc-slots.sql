-- OHC slots reuse training_sessions. Run once in Supabase > SQL Editor before merging.
-- Only changes something if the table limits which certificate types a session can have.
do $$
declare c record;
begin
  for c in select conname from pg_constraint
    where conrelid = 'public.training_sessions'::regclass and contype = 'c'
      and pg_get_constraintdef(oid) ilike '%cert_type%'
  loop
    execute format('alter table public.training_sessions drop constraint %I', c.conname);
    alter table public.training_sessions
      add constraint training_sessions_cert_type_check check (cert_type in ('bfs','ohc','fsc','fac','pic'));
  end loop;
end $$;
