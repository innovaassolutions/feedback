-- Session recordings, at Todd's request: the course team uploads the session's video (a Teams
-- recording is about 500 MB an hour) and learners watch it on the session page. The plan left
-- hosting video out; see docs/DECISIONS.md.
--
-- Who sees a recording: the course's managers, and its enrolled learners once the session is past
-- draft, the same as a learners' document. Sponsors don't: a recording shows learners' faces,
-- voices and questions, and the sponsor sees only aggregates.
--
-- Storage path: recordings/{organization_id}/{course_id}/{session_id}/{recording_id}/{file}

create table public.recordings (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  course_id uuid not null references public.courses (id) on delete cascade,
  session_id uuid not null references public.sessions (id) on delete cascade,
  title text not null check (length(title) between 1 and 200),
  storage_path text not null unique,
  file_name text not null,
  size_bytes bigint not null check (size_bytes > 0),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now()
);
alter table public.recordings enable row level security;
create index recordings_session_idx on public.recordings (session_id, created_at);

create policy recordings_select on public.recordings for select to authenticated
  using (public.can_manage_course(course_id)
         or (public.is_enrolled(course_id)
             and exists (select 1 from public.sessions s where s.id = session_id and s.state <> 'draft')));
create policy recordings_write on public.recordings for all to authenticated
  using (public.can_manage_course(course_id))
  with check (public.can_manage_course(course_id) and organization_id = public.course_org(course_id)
              and exists (select 1 from public.sessions s where s.id = session_id and s.course_id = recordings.course_id));

-- A private bucket, MP4 only, up to 2 GB a file. The project's own upload limit must be at least as
-- large for big files to arrive (Storage settings in the Supabase dashboard).
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('recordings', 'recordings', false, 2147483648, array['video/mp4'])
on conflict (id) do nothing;

-- Reading a stored recording follows the table's rules; writing needs a manager of the course in
-- the path's second folder.
create policy recordings_objects_select on storage.objects for select to authenticated
  using (bucket_id = 'recordings' and exists (select 1 from public.recordings r where r.storage_path = objects.name));
create policy recordings_objects_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'recordings' and public.can_manage_course(((storage.foldername(name))[2])::uuid));
create policy recordings_objects_delete on storage.objects for delete to authenticated
  using (bucket_id = 'recordings' and public.can_manage_course(((storage.foldername(name))[2])::uuid));
