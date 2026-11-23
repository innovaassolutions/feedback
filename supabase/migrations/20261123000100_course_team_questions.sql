-- The course team adds questions to a session's Q&A board, at Todd's request: in some cultures
-- learners rarely ask in public, so an instructor or admin posts the questions they know learners
-- have, with an answer or for the Librarian to answer. Such a question has origin 'instructor'
-- and shows as from the instructor, never as a learner's.
alter table public.questions drop constraint questions_origin_check;
alter table public.questions add constraint questions_origin_check check (origin in ('board', 'interview', 'instructor'));

-- Learners can't post a question that would show as the instructor's.
drop policy questions_insert on public.questions;
create policy questions_insert on public.questions for insert to authenticated
  with check (public.is_enrolled(course_id) and state = 'open'
              and origin in ('board', 'interview')
              and (author_id is null or author_id = auth.uid())
              and organization_id = public.course_org(course_id)
              and exists (select 1 from public.sessions s where s.id = session_id and s.course_id = questions.course_id and s.state in ('open', 'closed')));

-- The course's instructors and its organization's admins, as they answer and moderate. The poster
-- is recorded; the board shows the question as the instructor's, not by name.
create policy questions_insert_course_team on public.questions for insert to authenticated
  with check (public.reads_course_detail(course_id) and state = 'open'
              and origin = 'instructor'
              and author_id = auth.uid() and author_name is null
              and organization_id = public.course_org(course_id)
              and exists (select 1 from public.sessions s where s.id = session_id and s.course_id = questions.course_id and s.state in ('open', 'closed')));
