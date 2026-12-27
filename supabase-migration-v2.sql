-- ============================================================================
-- LUCKY CLASS - MIGRATION SQL V2 (AN TOÀN, CHỈ THÊM, CHẠY LẠI KHÔNG LỖI)
-- ============================================================================
-- MỤC ĐÍCH:
--   1. Thêm cột updated_at, deleted_at (xóa mềm) cho mọi bảng đồng bộ hiện có.
--   2. Nâng cấp bảo mật PIN giáo viên (bắt đổi PIN mặc định 1402, giới hạn nhập sai).
--   3. Thêm 3 bảng mới cho Bài tập trực tuyến (assignments, assignment_classes,
--      assignment_attempts) tách biệt hoàn toàn khỏi score_history (điểm vòng quay).
--   4. Thêm hàm RPC bảo mật cho Học sinh (không lộ đáp án trước khi nộp, không
--      tải toàn bộ danh sách lớp) và Giáo viên (thống kê trực tiếp mỗi 5 giây
--      có kiểm tra header x-teacher-token).
--   5. Siết RLS trên bảng students, game_sessions, score_history nhưng vẫn giữ
--      nguyên chức năng tra cứu điểm cá nhân qua hàm RPC.
--
-- CAM KẾT AN TOÀN:
--   - KHÔNG có lệnh DROP TABLE, DROP COLUMN, TRUNCATE hay DELETE dữ liệu người dùng.
--   - Idempotent: có thể chạy lại nhiều lần trong Supabase SQL Editor mà không lỗi.
--   - Chạy SAU file supabase-schema.sql (nếu là dự án mới). Với dự án cũ đã có
--     dữ liệu, chỉ cần chạy trực tiếp file này!
-- ============================================================================

create extension if not exists pgcrypto;

-- ============================================================================
-- 1. HÀM TIỆN ÍCH: CẬP NHẬT updated_at TỰ ĐỘNG & CHUẨN HÓA TIẾNG VIỆT
-- ============================================================================

create or replace function public.lc_set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;

-- Chuẩn hóa họ tên tiếng Việt không phân biệt hoa/thường, dấu và khoảng trắng thừa
-- (Thuần SQL, không phụ thuộc extension unaccent)
create or replace function public.vn_normalize(p_input text)
returns text
language sql
immutable
as $$
  select trim(
    regexp_replace(
      regexp_replace(
        translate(
          lower(coalesce(p_input, '')),
          'àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđ',
          'aaaaaaaaaaaaaaaaaeeeeeeeeeeeiiiiiooooooooooooooooouuuuuuuuuuuyyyyyd'
        ),
        '[.,;:!?]+$', '', 'g'
      ),
      '\s+', ' ', 'g'
    )
  );
$$;

-- Loại bỏ đáp án & giải thích khỏi mảng câu hỏi trước khi gửi về máy học sinh
create or replace function public.lc_strip_answers(p_questions jsonb)
returns jsonb
language sql
immutable
as $$
  select coalesce(
    (
      select jsonb_agg(
        (q - 'answer' - 'explanation' - 'expectedAnswer' - 'expected_answer')
        || case
          when jsonb_typeof(q -> 'subItems') = 'array' then
            jsonb_build_object(
              'subItems',
              coalesce(
                (
                  select jsonb_agg(si - 'answer')
                  from jsonb_array_elements(q -> 'subItems') si
                ),
                '[]'::jsonb
              )
            )
          else '{}'::jsonb
        end
        order by ord
      )
      from jsonb_array_elements(coalesce(p_questions, '[]'::jsonb)) with ordinality as t(q, ord)
    ),
    '[]'::jsonb
  );
$$;

-- ============================================================================
-- 2. THÊM CỘT updated_at & deleted_at CHO CÁC BẢNG HIỆN CÓ (KHÔNG XÓA DỮ LIỆU)
-- ============================================================================

alter table public.schools add column if not exists updated_at timestamptz not null default now();
alter table public.schools add column if not exists deleted_at timestamptz default null;

alter table public.grades add column if not exists updated_at timestamptz not null default now();
alter table public.grades add column if not exists deleted_at timestamptz default null;

alter table public.classes add column if not exists updated_at timestamptz not null default now();
alter table public.classes add column if not exists deleted_at timestamptz default null;

alter table public.students add column if not exists updated_at timestamptz not null default now();
alter table public.students add column if not exists deleted_at timestamptz default null;

alter table public.questions add column if not exists updated_at timestamptz not null default now();
alter table public.questions add column if not exists deleted_at timestamptz default null;

alter table public.game_sessions add column if not exists updated_at timestamptz not null default now();
alter table public.game_sessions add column if not exists deleted_at timestamptz default null;

alter table public.score_history add column if not exists updated_at timestamptz not null default now();
alter table public.score_history add column if not exists deleted_at timestamptz default null;

alter table public.class_posts add column if not exists updated_at timestamptz not null default now();
alter table public.class_posts add column if not exists deleted_at timestamptz default null;

-- Bổ sung cột bảo mật PIN trên teacher_auth
alter table public.teacher_auth add column if not exists must_change_pin boolean not null default true;
alter table public.teacher_auth add column if not exists failed_attempts int not null default 0;
alter table public.teacher_auth add column if not exists locked_until timestamptz default null;

-- Nếu giáo viên đã đổi PIN khác 1402 từ trước thì không bắt buộc đổi nữa
update public.teacher_auth
set must_change_pin = (crypt('1402', pin_hash) = pin_hash)
where id = 1;

-- Trigger tự cập nhật updated_at (chỉ tạo nếu chưa tồn tại)
do $$
declare
  tbl text;
begin
  foreach tbl in array array[
    'schools', 'grades', 'classes', 'students',
    'questions', 'game_sessions', 'score_history', 'class_posts'
  ] loop
    if not exists (
      select 1 from pg_trigger
      where tgname = 'trg_' || tbl || '_updated_at'
        and tgrelid = ('public.' || tbl)::regclass
    ) then
      execute format(
        'create trigger %I before update on public.%I for each row execute function public.lc_set_updated_at()',
        'trg_' || tbl || '_updated_at', tbl
      );
    end if;
  end loop;
end $$;

-- ============================================================================
-- 3. NÂNG CẤP HÀM ĐĂNG NHẬP & ĐỔI PIN GIÁO VIÊN (CHỐNG DÒ PIN + BẮT ĐỔI 1402)
-- ============================================================================

create or replace function public.verify_teacher_pin(input_pin text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.teacher_auth%rowtype;
  v_token uuid;
  v_failed int;
  v_lock_mins int;
  v_remaining_sec int;
  v_is_default boolean;
begin
  select * into v_row from public.teacher_auth where id = 1 for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'Chưa khởi tạo bảng teacher_auth.');
  end if;

  -- Kiểm tra khóa tạm do nhập sai nhiều lần
  if v_row.locked_until is not null and v_row.locked_until > now() then
    v_remaining_sec := greatest(1, ceil(extract(epoch from (v_row.locked_until - now())))::int);
    return jsonb_build_object(
      'ok', false,
      'locked', true,
      'retryAfterSec', v_remaining_sec,
      'error', format('Nhập sai quá nhiều lần. Vui lòng thử lại sau %s phút %s giây.',
        v_remaining_sec / 60, v_remaining_sec % 60)
    );
  end if;

  if coalesce(input_pin, '') !~ '^\d{4}$' or crypt(input_pin, v_row.pin_hash) <> v_row.pin_hash then
    v_failed := coalesce(v_row.failed_attempts, 0) + 1;
    if v_failed >= 5 then
      -- Khóa 5 phút sau 5 lần sai, tăng dần nếu tiếp tục sai
      v_lock_mins := case when v_failed >= 10 then 15 else 5 end;
      update public.teacher_auth
      set failed_attempts = v_failed,
          locked_until = now() + make_interval(mins => v_lock_mins),
          updated_at = now()
      where id = 1;
      return jsonb_build_object(
        'ok', false,
        'locked', true,
        'retryAfterSec', v_lock_mins * 60,
        'error', format('Bạn đã nhập sai %s lần. Tài khoản tạm khóa %s phút.', v_failed, v_lock_mins)
      );
    else
      update public.teacher_auth
      set failed_attempts = v_failed, updated_at = now()
      where id = 1;
      return jsonb_build_object(
        'ok', false,
        'remainingAttempts', 5 - v_failed,
        'error', format('Mã PIN không chính xác (còn %s lần thử).', 5 - v_failed)
      );
    end if;
  end if;

  -- Đăng nhập thành công: reset bộ đếm sai
  v_is_default := coalesce(v_row.must_change_pin, false) or (crypt('1402', v_row.pin_hash) = v_row.pin_hash);
  update public.teacher_auth
  set failed_attempts = 0, locked_until = null, must_change_pin = v_is_default, updated_at = now()
  where id = 1;

  delete from public.teacher_sessions where expires_at < now();
  insert into public.teacher_sessions default values returning token into v_token;

  return jsonb_build_object(
    'ok', true,
    'token', v_token::text,
    'mustChangePin', v_is_default
  );
end;
$$;

create or replace function public.change_teacher_pin(old_pin text, new_pin text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_row public.teacher_auth%rowtype;
  v_remaining_sec int;
begin
  if coalesce(new_pin, '') !~ '^\d{4}$' then
    return jsonb_build_object('ok', false, 'error', 'Mã PIN mới phải gồm đúng 4 chữ số.');
  end if;
  if new_pin = '1402' then
    return jsonb_build_object('ok', false, 'error', 'Không được sử dụng lại mã PIN mặc định 1402.');
  end if;

  select * into v_row from public.teacher_auth where id = 1 for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'Chưa khởi tạo bảng teacher_auth.');
  end if;

  if v_row.locked_until is not null and v_row.locked_until > now() then
    v_remaining_sec := greatest(1, ceil(extract(epoch from (v_row.locked_until - now())))::int);
    return jsonb_build_object('ok', false, 'error', format('Đang tạm khóa. Thử lại sau %s giây.', v_remaining_sec));
  end if;

  -- Bắt buộc đúng PIN cũ (và kiểm tra nếu có token giáo viên thì vẫn phải xác nhận PIN cũ)
  if coalesce(old_pin, '') = '' or crypt(old_pin, v_row.pin_hash) <> v_row.pin_hash then
    update public.teacher_auth
    set failed_attempts = coalesce(failed_attempts, 0) + 1,
        locked_until = case when coalesce(failed_attempts, 0) + 1 >= 5 then now() + interval '5 minutes' else locked_until end,
        updated_at = now()
    where id = 1;
    return jsonb_build_object('ok', false, 'error', 'Mã PIN hiện tại không đúng.');
  end if;

  update public.teacher_auth
  set pin_hash = crypt(new_pin, gen_salt('bf')),
      must_change_pin = false,
      failed_attempts = 0,
      locked_until = null,
      updated_at = now()
  where id = 1;

  return jsonb_build_object('ok', true);
end;
$$;

-- ============================================================================
-- 4. BẢNG MỚI CHO BÀI TẬP TRỰC TUYẾN (TÁCH RIÊNG KHỎI score_history)
-- ============================================================================

create table if not exists public.assignments (
  id text primary key,
  title text not null,
  description text default '',
  subject text default 'Chung',
  status text not null default 'draft' check (status in ('draft', 'published', 'closed')),
  open_at timestamptz default null,
  due_at timestamptz default null,
  allow_late boolean not null default true,
  time_limit_min int not null default 0 check (time_limit_min >= 0),
  max_attempts int not null default 1 check (max_attempts >= 0), -- 0 = không giới hạn
  show_answers_mode text not null default 'after_submit'
    check (show_answers_mode in ('never', 'after_submit', 'after_close')),
  true_false_mode text not null default 'full' check (true_false_mode in ('full', 'partial')),
  short_answer_tolerance numeric not null default 0.01,
  access_code text default '',
  require_student_code boolean not null default false,
  questions_snapshot jsonb not null default '[]'::jsonb,
  total_points numeric not null default 0,
  version int not null default 1,
  author_name text default 'Giáo viên',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz default null
);

create table if not exists public.assignment_classes (
  id text primary key,
  assignment_id text not null references public.assignments(id) on delete cascade,
  class_id text not null references public.classes(id) on delete cascade,
  school_id text default '',
  grade_id text default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz default null,
  unique (assignment_id, class_id)
);

create table if not exists public.assignment_attempts (
  id text primary key,
  assignment_id text not null references public.assignments(id) on delete cascade,
  assignment_version int not null default 1,
  class_id text not null references public.classes(id) on delete cascade,
  student_id text not null references public.students(id) on delete cascade,
  attempt_number int not null default 1,
  attempt_secret text not null default encode(gen_random_bytes(16), 'hex'),
  client_submission_id text unique default null,
  question_snapshot jsonb not null default '[]'::jsonb,
  answers jsonb not null default '{}'::jsonb,
  item_results jsonb not null default '[]'::jsonb,
  manual_grades jsonb not null default '{}'::jsonb,
  auto_score numeric not null default 0,
  manual_score numeric not null default 0,
  total_score numeric not null default 0,
  max_score numeric not null default 0,
  grading_status text not null default 'auto'
    check (grading_status in ('auto', 'pending_manual', 'graded')),
  status text not null default 'in_progress'
    check (status in ('in_progress', 'submitted', 'late')),
  is_late boolean not null default false,
  started_at timestamptz not null default now(),
  submitted_at timestamptz default null,
  teacher_feedback text default '',
  updated_at timestamptz not null default now(),
  deleted_at timestamptz default null
);

-- Indexes phục vụ tra cứu & thống kê nhanh
create index if not exists idx_assignment_classes_class on public.assignment_classes (class_id) where deleted_at is null;
create index if not exists idx_assignment_classes_assignment on public.assignment_classes (assignment_id) where deleted_at is null;
create index if not exists idx_assignment_attempts_lookup on public.assignment_attempts (assignment_id, class_id, student_id) where deleted_at is null;
create index if not exists idx_students_class_active on public.students (class_id) where deleted_at is null;
create index if not exists idx_score_history_student on public.score_history (student_id) where deleted_at is null;

-- Triggers updated_at cho 3 bảng mới
do $$
declare
  tbl text;
begin
  foreach tbl in array array['assignments', 'assignment_classes', 'assignment_attempts'] loop
    if not exists (
      select 1 from pg_trigger
      where tgname = 'trg_' || tbl || '_updated_at'
        and tgrelid = ('public.' || tbl)::regclass
    ) then
      execute format(
        'create trigger %I before update on public.%I for each row execute function public.lc_set_updated_at()',
        'trg_' || tbl || '_updated_at', tbl
      );
    end if;
  end loop;
end $$;

-- ============================================================================
-- 5. BẬT RLS & SIẾT QUYỀN ĐỌC CÔNG KHAI (CHẶN LỘ DANH SÁCH LỚP, ĐIỂM & ĐÁP ÁN)
-- ============================================================================

alter table public.assignments enable row level security;
alter table public.assignment_classes enable row level security;
alter table public.assignment_attempts enable row level security;

-- Gỡ policy đọc công khai cũ quá rộng trên students, game_sessions, score_history
-- (chức năng tra cứu điểm cá nhân được chuyển sang RPC student_lookup_profile)
do $$
begin
  if exists (select 1 from pg_policies where schemaname='public' and tablename='students' and policyname='public_read_students') then
    execute 'drop policy "public_read_students" on public.students';
  end if;
  if exists (select 1 from pg_policies where schemaname='public' and tablename='game_sessions' and policyname='public_read_sessions') then
    execute 'drop policy "public_read_sessions" on public.game_sessions';
  end if;
  if exists (select 1 from pg_policies where schemaname='public' and tablename='score_history' and policyname='public_read_scores') then
    execute 'drop policy "public_read_scores" on public.score_history';
  end if;
end $$;

-- Đảm bảo 3 bảng bài tập mới CHỈ giáo viên có token hợp lệ mới đọc/ghi trực tiếp
do $$
begin
  if not exists (select 1 from pg_policies where schemaname='public' and tablename='assignments' and policyname='teacher_all_assignments') then
    execute 'create policy "teacher_all_assignments" on public.assignments for all using (public.is_teacher_request()) with check (public.is_teacher_request())';
  end if;
  if not exists (select 1 from pg_policies where schemaname='public' and tablename='assignment_classes' and policyname='teacher_all_assignment_classes') then
    execute 'create policy "teacher_all_assignment_classes" on public.assignment_classes for all using (public.is_teacher_request()) with check (public.is_teacher_request())';
  end if;
  if not exists (select 1 from pg_policies where schemaname='public' and tablename='assignment_attempts' and policyname='teacher_all_assignment_attempts') then
    execute 'create policy "teacher_all_assignment_attempts" on public.assignment_attempts for all using (public.is_teacher_request()) with check (public.is_teacher_request())';
  end if;
end $$;

-- ============================================================================
-- 6. HÀM CHẤM ĐIỂM NỘI BỘ (CHẠY PHÍA SERVER, KHÔNG BAO GIỜ CHẠY Ở MÁY HS)
-- ============================================================================

create or replace function public.lc_grade_snapshot(
  p_snapshot jsonb,
  p_answers jsonb,
  p_tf_mode text default 'full',
  p_tol numeric default 0.01
)
returns jsonb
language plpgsql
immutable
as $$
declare
  v_q jsonb;
  v_qid text;
  v_qtype text;
  v_pts numeric;
  v_user_ans jsonb;
  v_correct_ans jsonb;
  v_results jsonb := '[]'::jsonb;
  v_auto_score numeric := 0;
  v_max_score numeric := 0;
  v_has_essay boolean := false;
  v_is_correct boolean;
  v_earned numeric;
  -- Temp vars
  v_sub jsonb;
  v_sub_label text;
  v_sub_expected boolean;
  v_sub_user boolean;
  v_tf_total int;
  v_tf_right int;
  v_acc_list jsonb;
  v_acc text;
  v_user_str text;
  v_user_norm text;
  v_acc_norm text;
  v_user_num numeric;
  v_acc_num numeric;
  v_u_arr text[];
  v_c_arr text[];
begin
  for v_q in select value from jsonb_array_elements(coalesce(p_snapshot, '[]'::jsonb)) loop
    v_qid := v_q ->> 'id';
    v_qtype := v_q ->> 'qType';
    v_pts := greatest(0, coalesce((v_q ->> 'points')::numeric, 1));
    v_max_score := v_max_score + v_pts;
    v_user_ans := coalesce(p_answers -> v_qid, 'null'::jsonb);
    v_correct_ans := v_q -> 'answer';
    v_is_correct := false;
    v_earned := 0;

    if v_qtype = 'single' then
      v_user_str := upper(trim(coalesce(v_user_ans #>> '{}', '')));
      v_is_correct := (v_user_str <> '' and v_user_str = upper(trim(coalesce(v_correct_ans #>> '{}', ''))));
      if v_is_correct then v_earned := v_pts; end if;

    elsif v_qtype = 'multiple' then
      select coalesce(array_agg(upper(trim(x)) order by upper(trim(x))), array[]::text[])
        into v_u_arr
      from jsonb_array_elements_text(
        case when jsonb_typeof(v_user_ans) = 'array' then v_user_ans else '[]'::jsonb end
      ) x
      where trim(x) <> '';

      select coalesce(array_agg(upper(trim(x)) order by upper(trim(x))), array[]::text[])
        into v_c_arr
      from jsonb_array_elements_text(
        case
          when jsonb_typeof(v_correct_ans) = 'array' then v_correct_ans
          when jsonb_typeof(v_correct_ans) = 'string' then jsonb_build_array(v_correct_ans #>> '{}')
          else '[]'::jsonb
        end
      ) x
      where trim(x) <> '';

      v_is_correct := (array_length(v_c_arr, 1) > 0 and v_u_arr = v_c_arr);
      if v_is_correct then v_earned := v_pts; end if;

    elsif v_qtype = 'true_false' then
      v_tf_total := 0;
      v_tf_right := 0;
      for v_sub in select value from jsonb_array_elements(coalesce(v_q -> 'subItems', '[]'::jsonb)) loop
        v_sub_label := v_sub ->> 'label';
        v_tf_total := v_tf_total + 1;
        v_sub_expected := case
          when jsonb_typeof(v_correct_ans) = 'object' and (v_correct_ans ? v_sub_label)
            then (v_correct_ans ->> v_sub_label)::boolean
          else coalesce((v_sub ->> 'answer')::boolean, false)
        end;
        v_sub_user := case
          when jsonb_typeof(v_user_ans) = 'object' and (v_user_ans ? v_sub_label)
            and jsonb_typeof(v_user_ans -> v_sub_label) = 'boolean'
            then (v_user_ans ->> v_sub_label)::boolean
          else null
        end;
        if v_sub_user is not null and v_sub_user = v_sub_expected then
          v_tf_right := v_tf_right + 1;
        end if;
      end loop;

      if v_tf_total > 0 then
        if p_tf_mode = 'partial' then
          v_earned := round(v_pts * v_tf_right::numeric / v_tf_total::numeric, 2);
          v_is_correct := (v_tf_right = v_tf_total);
        else
          v_is_correct := (v_tf_right = v_tf_total);
          if v_is_correct then v_earned := v_pts; end if;
        end if;
      end if;

    elsif v_qtype = 'short_answer' then
      v_user_str := trim(coalesce(v_user_ans #>> '{}', ''));
      v_user_norm := public.vn_normalize(v_user_str);
      v_acc_list := case
        when jsonb_typeof(v_correct_ans) = 'array' then v_correct_ans
        when jsonb_typeof(v_correct_ans) = 'string' then to_jsonb(string_to_array(v_correct_ans #>> '{}', '|'))
        when jsonb_typeof(v_correct_ans) = 'number' then jsonb_build_array(v_correct_ans #>> '{}')
        else '[]'::jsonb
      end;

      if v_user_str <> '' then
        for v_acc in select value from jsonb_array_elements_text(v_acc_list) loop
          v_acc_norm := public.vn_normalize(v_acc);
          if v_acc_norm <> '' and v_user_norm = v_acc_norm then
            v_is_correct := true;
            exit;
          end if;
          -- So sánh số học với sai số p_tol (hỗ trợ dấu phẩy thập phân)
          begin
            v_user_num := replace(v_user_str, ',', '.')::numeric;
            v_acc_num := replace(trim(v_acc), ',', '.')::numeric;
            if abs(v_user_num - v_acc_num) <= greatest(0, coalesce(p_tol, 0.01)) then
              v_is_correct := true;
              exit;
            end if;
          exception when others then
            -- không phải số, bỏ qua
          end;
        end loop;
      end if;
      if v_is_correct then v_earned := v_pts; end if;

    elsif v_qtype = 'essay' then
      v_has_essay := true;
      v_is_correct := null;
      v_earned := 0;
    end if;

    v_auto_score := v_auto_score + coalesce(v_earned, 0);
    v_results := v_results || jsonb_build_array(jsonb_build_object(
      'questionId', v_qid,
      'qType', v_qtype,
      'isCorrect', v_is_correct,
      'earned', round(coalesce(v_earned, 0), 2),
      'maxPoints', v_pts
    ));
  end loop;

  return jsonb_build_object(
    'autoScore', round(v_auto_score, 2),
    'maxScore', round(v_max_score, 2),
    'hasEssay', v_has_essay,
    'itemResults', v_results
  );
end;
$$;

-- ============================================================================
-- 7. RPC HỌC SINH: TRA CỨU ĐIỂM (THAY THẾ ĐỌC TRỰC TIẾP students/score_history)
-- ============================================================================

create or replace function public.student_lookup_profile(
  p_class_id text,
  p_name text,
  p_student_id text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_norm text;
  v_exact_count int;
  v_matches jsonb;
  v_st public.students%rowtype;
  v_sessions jsonb;
  v_scores jsonb;
begin
  if coalesce(p_class_id, '') = '' then
    return jsonb_build_object('ok', false, 'error', 'Vui lòng chọn Trường, Khối và Lớp.');
  end if;

  -- Trường hợp HS đã chọn đúng ứng viên khi trùng tên
  if coalesce(p_student_id, '') <> '' then
    select * into v_st
    from public.students
    where id = p_student_id and class_id = p_class_id and deleted_at is null;
    if not found then
      return jsonb_build_object('ok', false, 'error', 'Không tìm thấy học sinh trong lớp này.');
    end if;
  else
    v_norm := public.vn_normalize(p_name);
    if length(v_norm) < 2 then
      return jsonb_build_object('ok', false, 'error', 'Vui lòng nhập ít nhất 2 ký tự họ tên.');
    end if;

    -- Ưu tiên khớp chính xác họ tên (không dấu, không phân biệt hoa thường)
    select count(*) into v_exact_count
    from public.students s
    where s.class_id = p_class_id
      and s.deleted_at is null
      and public.vn_normalize(s.full_name) = v_norm;

    if v_exact_count > 0 then
      select jsonb_agg(jsonb_build_object(
        'id', s.id,
        'fullName', s.full_name,
        'group', coalesce(s.group_name, ''),
        'codeHint', case when coalesce(s.student_code, '') <> '' then '***' || right(s.student_code, 3) else '' end
      ) order by s.group_name, s.student_code, s.id)
      into v_matches
      from public.students s
      where s.class_id = p_class_id
        and s.deleted_at is null
        and public.vn_normalize(s.full_name) = v_norm;
    else
      -- Chỉ cho phép tìm theo chuỗi con khi nhập đủ từ 3 ký tự trở lên
      if length(v_norm) < 3 then
        return jsonb_build_object('ok', true, 'status', 'not_found', 'candidates', '[]'::jsonb);
      end if;
      select jsonb_agg(jsonb_build_object(
        'id', s.id,
        'fullName', s.full_name,
        'group', coalesce(s.group_name, ''),
        'codeHint', case when coalesce(s.student_code, '') <> '' then '***' || right(s.student_code, 3) else '' end
      ) order by s.full_name, s.group_name, s.id)
      into v_matches
      from (
        select *
        from public.students s
        where s.class_id = p_class_id
          and s.deleted_at is null
          and public.vn_normalize(s.full_name) like '%' || v_norm || '%'
        limit 10
      ) s;
    end if;

    if v_matches is null or jsonb_array_length(v_matches) = 0 then
      return jsonb_build_object('ok', true, 'status', 'not_found', 'candidates', '[]'::jsonb);
    end if;

    if jsonb_array_length(v_matches) > 1 then
      return jsonb_build_object('ok', true, 'status', 'multiple', 'candidates', v_matches);
    end if;

    select * into v_st from public.students where id = (v_matches -> 0 ->> 'id');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', gs.id,
    'title', gs.title,
    'semester', gs.semester,
    'status', gs.status,
    'createdAt', gs.created_at
  ) order by gs.created_at desc), '[]'::jsonb)
  into v_sessions
  from public.game_sessions gs
  where gs.class_id = v_st.class_id and gs.deleted_at is null;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', sh.id,
    'sessionId', sh.session_id,
    'classId', sh.class_id,
    'studentId', sh.student_id,
    'actionType', sh.action_type,
    'isCorrect', sh.is_correct,
    'delta', sh.delta,
    'reason', sh.reason,
    'wheelLabel', sh.wheel_label,
    'semester', sh.semester,
    'createdAt', sh.created_at
  ) order by sh.created_at desc), '[]'::jsonb)
  into v_scores
  from public.score_history sh
  where sh.student_id = v_st.id and sh.class_id = v_st.class_id and sh.deleted_at is null;

  return jsonb_build_object(
    'ok', true,
    'status', 'found',
    'student', jsonb_build_object(
      'id', v_st.id,
      'classId', v_st.class_id,
      'schoolId', v_st.school_id,
      'gradeId', v_st.grade_id,
      'fullName', v_st.full_name,
      'group', coalesce(v_st.group_name, '')
    ),
    'sessions', v_sessions,
    'scores', v_scores
  );
end;
$$;

-- ============================================================================
-- 8. RPC HỌC SINH: XEM BÀI TẬP, ĐỌC ĐỀ (KHÔNG ĐÁP ÁN), LƯU NHÁP & NỘP BÀI
-- ============================================================================

-- Danh sách bài tập trực tuyến của một lớp (KHÔNG trả đáp án, KHÔNG trả access_code, KHÔNG trả bài người khác)
create or replace function public.student_list_assignments(p_class_id text)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', a.id,
    'title', a.title,
    'description', coalesce(a.description, ''),
    'subject', coalesce(a.subject, 'Chung'),
    'status', a.status,
    'openAt', a.open_at,
    'dueAt', a.due_at,
    'allowLate', a.allow_late,
    'timeLimitMin', a.time_limit_min,
    'maxAttempts', a.max_attempts,
    'showAnswersMode', a.show_answers_mode,
    'requiresAccessCode', (coalesce(a.access_code, '') <> ''),
    'requireStudentCode', a.require_student_code,
    'questionCount', jsonb_array_length(coalesce(a.questions_snapshot, '[]'::jsonb)),
    'totalPoints', a.total_points,
    'version', a.version,
    'authorName', coalesce(a.author_name, 'Giáo viên'),
    'updatedAt', a.updated_at
  ) order by coalesce(a.due_at, a.created_at) desc, a.created_at desc), '[]'::jsonb)
  from public.assignments a
  join public.assignment_classes ac
    on ac.assignment_id = a.id
   and ac.class_id = p_class_id
   and ac.deleted_at is null
  where a.deleted_at is null
    and a.status in ('published', 'closed');
$$;

-- Xác thực học sinh trước khi làm bài (hỗ trợ trùng tên + mã bài tập + mã HS)
create or replace function public.student_verify_for_assignment(
  p_assignment_id text,
  p_class_id text,
  p_full_name text,
  p_student_code text default '',
  p_access_code text default '',
  p_selected_student_id text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_a public.assignments%rowtype;
  v_norm text;
  v_candidates jsonb;
  v_st public.students%rowtype;
  v_used_attempts int;
  v_my_attempts jsonb;
begin
  select a.* into v_a
  from public.assignments a
  join public.assignment_classes ac
    on ac.assignment_id = a.id and ac.class_id = p_class_id and ac.deleted_at is null
  where a.id = p_assignment_id and a.deleted_at is null and a.status in ('published', 'closed');

  if not found then
    return jsonb_build_object('ok', false, 'error', 'Bài tập không tồn tại hoặc chưa được giao cho lớp này.');
  end if;

  if coalesce(v_a.access_code, '') <> '' and upper(trim(coalesce(p_access_code, ''))) <> upper(trim(v_a.access_code)) then
    return jsonb_build_object('ok', false, 'error', 'Mã bài tập không chính xác. Vui lòng kiểm tra lại với giáo viên.');
  end if;

  if coalesce(p_selected_student_id, '') <> '' then
    select * into v_st from public.students
    where id = p_selected_student_id and class_id = p_class_id and deleted_at is null;
    if not found then
      return jsonb_build_object('ok', false, 'error', 'Không tìm thấy học sinh trong lớp này.');
    end if;
  else
    v_norm := public.vn_normalize(p_full_name);
    if length(v_norm) < 2 then
      return jsonb_build_object('ok', false, 'error', 'Vui lòng nhập đầy đủ họ và tên của bạn.');
    end if;

    select jsonb_agg(jsonb_build_object(
      'id', s.id,
      'fullName', s.full_name,
      'group', coalesce(s.group_name, ''),
      'codeHint', case when coalesce(s.student_code, '') <> '' then '***' || right(s.student_code, 3) else '' end
    ) order by s.group_name, s.student_code, s.id)
    into v_candidates
    from public.students s
    where s.class_id = p_class_id
      and s.deleted_at is null
      and public.vn_normalize(s.full_name) = v_norm;

    if v_candidates is null or jsonb_array_length(v_candidates) = 0 then
      return jsonb_build_object('ok', false, 'status', 'not_found',
        'error', 'Không tìm thấy họ tên của bạn trong danh sách lớp. Vui lòng kiểm tra lại chính tả, dấu cách hoặc lớp học (hệ thống không tự tạo học sinh mới).');
    end if;

    if jsonb_array_length(v_candidates) > 1 then
      -- Nếu HS đã nhập mã học sinh thì lọc tiếp theo mã
      if coalesce(trim(p_student_code), '') <> '' then
        select * into v_st
        from public.students s
        where s.class_id = p_class_id
          and s.deleted_at is null
          and public.vn_normalize(s.full_name) = v_norm
          and upper(trim(coalesce(s.student_code, ''))) = upper(trim(p_student_code))
        limit 1;
        if not found then
          return jsonb_build_object('ok', true, 'status', 'multiple', 'candidates', v_candidates,
            'error', 'Mã học sinh chưa khớp với các bạn trùng tên. Vui lòng chọn đúng tổ/mã của bạn.');
        end if;
      else
        return jsonb_build_object('ok', true, 'status', 'multiple', 'candidates', v_candidates);
      end if;
    else
      select * into v_st from public.students where id = (v_candidates -> 0 ->> 'id');
    end if;
  end if;

  if v_a.require_student_code then
    if coalesce(trim(v_st.student_code), '') = '' then
      return jsonb_build_object('ok', false, 'error', 'Bài tập yêu cầu mã học sinh nhưng hồ sơ của bạn chưa được giáo viên cấp mã.');
    end if;
    if upper(trim(coalesce(p_student_code, ''))) <> upper(trim(v_st.student_code)) then
      return jsonb_build_object('ok', false, 'error', 'Mã học sinh không chính xác.');
    end if;
  end if;

  select count(*) into v_used_attempts
  from public.assignment_attempts
  where assignment_id = p_assignment_id
    and class_id = p_class_id
    and student_id = v_st.id
    and deleted_at is null
    and status in ('submitted', 'late');

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', t.id,
    'attemptNumber', t.attempt_number,
    'status', t.status,
    'isLate', t.is_late,
    'totalScore', t.total_score,
    'maxScore', t.max_score,
    'gradingStatus', t.grading_status,
    'submittedAt', t.submitted_at
  ) order by t.attempt_number desc), '[]'::jsonb)
  into v_my_attempts
  from public.assignment_attempts t
  where t.assignment_id = p_assignment_id
    and t.class_id = p_class_id
    and t.student_id = v_st.id
    and t.deleted_at is null;

  return jsonb_build_object(
    'ok', true,
    'status', 'verified',
    'student', jsonb_build_object(
      'id', v_st.id,
      'fullName', v_st.full_name,
      'group', coalesce(v_st.group_name, ''),
      'classId', v_st.class_id
    ),
    'usedAttempts', v_used_attempts,
    'maxAttempts', v_a.max_attempts,
    'canStartNew', (
      v_a.status = 'published'
      and (v_a.open_at is null or now() >= v_a.open_at)
      and (v_a.due_at is null or now() <= v_a.due_at or v_a.allow_late)
      and (v_a.max_attempts = 0 or v_used_attempts < v_a.max_attempts)
    ),
    'myAttempts', v_my_attempts
  );
end;
$$;

-- Bắt đầu hoặc tiếp tục lượt làm bài (chỉ trả đề KHÔNG CÓ đáp án & giải thích)
create or replace function public.student_start_attempt(
  p_assignment_id text,
  p_class_id text,
  p_student_id text,
  p_student_code text default '',
  p_access_code text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_a public.assignments%rowtype;
  v_st public.students%rowtype;
  v_existing public.assignment_attempts%rowtype;
  v_submitted_count int;
  v_new_attempt public.assignment_attempts%rowtype;
  v_new_id text;
  v_secret text;
begin
  select a.* into v_a
  from public.assignments a
  join public.assignment_classes ac
    on ac.assignment_id = a.id and ac.class_id = p_class_id and ac.deleted_at is null
  where a.id = p_assignment_id and a.deleted_at is null;

  if not found or v_a.status <> 'published' then
    return jsonb_build_object('ok', false, 'error', 'Bài tập hiện không mở để làm bài.');
  end if;

  if v_a.open_at is not null and now() < v_a.open_at then
    return jsonb_build_object('ok', false, 'error', 'Chưa đến thời điểm mở bài tập này.');
  end if;

  if v_a.due_at is not null and now() > v_a.due_at and not v_a.allow_late then
    return jsonb_build_object('ok', false, 'error', 'Bài tập đã hết hạn nộp.');
  end if;

  if coalesce(v_a.access_code, '') <> '' and upper(trim(coalesce(p_access_code, ''))) <> upper(trim(v_a.access_code)) then
    return jsonb_build_object('ok', false, 'error', 'Mã bài tập không chính xác.');
  end if;

  select * into v_st from public.students
  where id = p_student_id and class_id = p_class_id and deleted_at is null;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'Không tìm thấy học sinh trong lớp này.');
  end if;

  if v_a.require_student_code and upper(trim(coalesce(p_student_code, ''))) <> upper(trim(coalesce(v_st.student_code, ''))) then
    return jsonb_build_object('ok', false, 'error', 'Mã học sinh không chính xác.');
  end if;

  -- Nếu đang có lượt làm dở thì tiếp tục lượt đó
  select * into v_existing
  from public.assignment_attempts
  where assignment_id = p_assignment_id
    and class_id = p_class_id
    and student_id = p_student_id
    and status = 'in_progress'
    and deleted_at is null
  order by attempt_number desc
  limit 1;

  if found then
    return jsonb_build_object(
      'ok', true,
      'resumed', true,
      'attempt', jsonb_build_object(
        'id', v_existing.id,
        'attemptSecret', v_existing.attempt_secret,
        'attemptNumber', v_existing.attempt_number,
        'assignmentVersion', v_existing.assignment_version,
        'startedAt', v_existing.started_at,
        'answers', v_existing.answers,
        'questions', public.lc_strip_answers(v_existing.question_snapshot),
        'timeLimitMin', v_a.time_limit_min,
        'dueAt', v_a.due_at,
        'allowLate', v_a.allow_late,
        'title', v_a.title,
        'description', coalesce(v_a.description, '')
      )
    );
  end if;

  select count(*) into v_submitted_count
  from public.assignment_attempts
  where assignment_id = p_assignment_id
    and class_id = p_class_id
    and student_id = p_student_id
    and status in ('submitted', 'late')
    and deleted_at is null;

  if v_a.max_attempts > 0 and v_submitted_count >= v_a.max_attempts then
    return jsonb_build_object('ok', false, 'error', 'Bạn đã dùng hết số lần làm bài cho phép.');
  end if;

  v_new_id := 'att_' || extract(epoch from now())::bigint::text || '_' || encode(gen_random_bytes(4), 'hex');
  v_secret := encode(gen_random_bytes(16), 'hex');

  insert into public.assignment_attempts (
    id, assignment_id, assignment_version, class_id, student_id,
    attempt_number, attempt_secret, question_snapshot, answers,
    max_score, status, started_at
  )
  values (
    v_new_id, v_a.id, v_a.version, p_class_id, p_student_id,
    v_submitted_count + 1, v_secret, v_a.questions_snapshot, '{}'::jsonb,
    v_a.total_points, 'in_progress', now()
  )
  returning * into v_new_attempt;

  return jsonb_build_object(
    'ok', true,
    'resumed', false,
    'attempt', jsonb_build_object(
      'id', v_new_attempt.id,
      'attemptSecret', v_new_attempt.attempt_secret,
      'attemptNumber', v_new_attempt.attempt_number,
      'assignmentVersion', v_new_attempt.assignment_version,
      'startedAt', v_new_attempt.started_at,
      'answers', v_new_attempt.answers,
      'questions', public.lc_strip_answers(v_new_attempt.question_snapshot),
      'timeLimitMin', v_a.time_limit_min,
      'dueAt', v_a.due_at,
      'allowLate', v_a.allow_late,
      'title', v_a.title,
      'description', coalesce(v_a.description, '')
    )
  );
end;
$$;

-- Lưu nháp bài làm của học sinh (bắt buộc có attempt_secret)
create or replace function public.student_save_attempt_draft(
  p_attempt_id text,
  p_attempt_secret text,
  p_answers jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_att public.assignment_attempts%rowtype;
begin
  select * into v_att from public.assignment_attempts
  where id = p_attempt_id and attempt_secret = p_attempt_secret and deleted_at is null;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'Không tìm thấy phiên làm bài hợp lệ.');
  end if;
  if v_att.status <> 'in_progress' then
    return jsonb_build_object('ok', false, 'error', 'Bài làm này đã được nộp rồi.');
  end if;

  update public.assignment_attempts
  set answers = coalesce(p_answers, '{}'::jsonb), updated_at = now()
  where id = p_attempt_id;

  return jsonb_build_object('ok', true, 'savedAt', now());
end;
$$;

-- Nộp bài làm (idempotent theo client_submission_id, chấm điểm & kiểm hạn phía server)
create or replace function public.student_submit_attempt(
  p_attempt_id text,
  p_attempt_secret text,
  p_answers jsonb,
  p_client_submission_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_att public.assignment_attempts%rowtype;
  v_a public.assignments%rowtype;
  v_graded jsonb;
  v_is_late boolean := false;
  v_show_answers boolean := false;
  v_status text;
  v_gstatus text;
begin
  -- Chống nộp trùng khi mạng chập chờn
  if coalesce(p_client_submission_id, '') <> '' then
    select * into v_att from public.assignment_attempts
    where client_submission_id = p_client_submission_id and deleted_at is null;
    if found then
      if v_att.attempt_secret <> p_attempt_secret then
        return jsonb_build_object('ok', false, 'error', 'Mã nộp bài không hợp lệ.');
      end if;
      select * into v_a from public.assignments where id = v_att.assignment_id;
      v_show_answers := (
        v_a.show_answers_mode = 'after_submit'
        or (v_a.show_answers_mode = 'after_close' and (v_a.status = 'closed' or (v_a.due_at is not null and now() > v_a.due_at)))
      );
      return jsonb_build_object(
        'ok', true,
        'duplicate', true,
        'result', jsonb_build_object(
          'id', v_att.id,
          'status', v_att.status,
          'isLate', v_att.is_late,
          'autoScore', v_att.auto_score,
          'manualScore', v_att.manual_score,
          'totalScore', v_att.total_score,
          'maxScore', v_att.max_score,
          'gradingStatus', v_att.grading_status,
          'submittedAt', v_att.submitted_at,
          'showAnswers', v_show_answers,
          'itemResults', case when v_show_answers then v_att.item_results else '[]'::jsonb end,
          'questions', case when v_show_answers then v_att.question_snapshot else public.lc_strip_answers(v_att.question_snapshot) end,
          'answers', v_att.answers
        )
      );
    end if;
  end if;

  select * into v_att from public.assignment_attempts
  where id = p_attempt_id and attempt_secret = p_attempt_secret and deleted_at is null
  for update;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'Không tìm thấy phiên làm bài hợp lệ.');
  end if;

  select * into v_a from public.assignments where id = v_att.assignment_id;

  -- Nếu đã nộp trước đó thì trả kết quả cũ, không ghi đè hay tạo bản trùng
  if v_att.status in ('submitted', 'late') then
    v_show_answers := (
      v_a.show_answers_mode = 'after_submit'
      or (v_a.show_answers_mode = 'after_close' and (v_a.status = 'closed' or (v_a.due_at is not null and now() > v_a.due_at)))
    );
    return jsonb_build_object(
      'ok', true,
      'duplicate', true,
      'result', jsonb_build_object(
        'id', v_att.id,
        'status', v_att.status,
        'isLate', v_att.is_late,
        'autoScore', v_att.auto_score,
        'manualScore', v_att.manual_score,
        'totalScore', v_att.total_score,
        'maxScore', v_att.max_score,
        'gradingStatus', v_att.grading_status,
        'submittedAt', v_att.submitted_at,
        'showAnswers', v_show_answers,
        'itemResults', case when v_show_answers then v_att.item_results else '[]'::jsonb end,
        'questions', case when v_show_answers then v_att.question_snapshot else public.lc_strip_answers(v_att.question_snapshot) end,
        'answers', v_att.answers
      )
    );
  end if;

  -- Kiểm tra hạn nộp (tính cả giới hạn thời gian làm bài nếu có, nới 60s cho độ trễ mạng)
  if v_a.due_at is not null and now() > (v_a.due_at + interval '60 seconds') then
    if not v_a.allow_late then
      return jsonb_build_object('ok', false, 'error', 'Đã quá hạn nộp bài và bài tập không cho phép nộp trễ.');
    end if;
    v_is_late := true;
  end if;

  if v_a.time_limit_min > 0 and now() > (v_att.started_at + make_interval(mins => v_a.time_limit_min) + interval '60 seconds') then
    v_is_late := true;
  end if;

  v_graded := public.lc_grade_snapshot(
    v_att.question_snapshot,
    coalesce(p_answers, '{}'::jsonb),
    v_a.true_false_mode,
    v_a.short_answer_tolerance
  );

  v_status := case when v_is_late then 'late' else 'submitted' end;
  v_gstatus := case when coalesce((v_graded ->> 'hasEssay')::boolean, false) then 'pending_manual' else 'auto' end;

  update public.assignment_attempts
  set answers = coalesce(p_answers, '{}'::jsonb),
      item_results = v_graded -> 'itemResults',
      auto_score = coalesce((v_graded ->> 'autoScore')::numeric, 0),
      total_score = coalesce((v_graded ->> 'autoScore')::numeric, 0) + manual_score,
      max_score = coalesce((v_graded ->> 'maxScore')::numeric, 0),
      grading_status = v_gstatus,
      status = v_status,
      is_late = v_is_late,
      client_submission_id = nullif(coalesce(p_client_submission_id, ''), ''),
      submitted_at = now(),
      updated_at = now()
  where id = v_att.id
  returning * into v_att;

  v_show_answers := (
    v_a.show_answers_mode = 'after_submit'
    or (v_a.show_answers_mode = 'after_close' and (v_a.status = 'closed' or (v_a.due_at is not null and now() > v_a.due_at)))
  );

  return jsonb_build_object(
    'ok', true,
    'duplicate', false,
    'result', jsonb_build_object(
      'id', v_att.id,
      'status', v_att.status,
      'isLate', v_att.is_late,
      'autoScore', v_att.auto_score,
      'manualScore', v_att.manual_score,
      'totalScore', v_att.total_score,
      'maxScore', v_att.max_score,
      'gradingStatus', v_att.grading_status,
      'submittedAt', v_att.submitted_at,
      'teacherFeedback', coalesce(v_att.teacher_feedback, ''),
      'showAnswers', v_show_answers,
      'itemResults', case when v_show_answers then v_att.item_results else '[]'::jsonb end,
      'questions', case when v_show_answers then v_att.question_snapshot else public.lc_strip_answers(v_att.question_snapshot) end,
      'answers', v_att.answers
    )
  );
end;
$$;

-- Xem lại kết quả của chính mình (bắt buộc attempt_secret)
create or replace function public.student_get_attempt_result(
  p_attempt_id text,
  p_attempt_secret text
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_att public.assignment_attempts%rowtype;
  v_a public.assignments%rowtype;
  v_show_answers boolean;
begin
  select * into v_att from public.assignment_attempts
  where id = p_attempt_id and attempt_secret = p_attempt_secret and deleted_at is null;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'Không tìm thấy bài làm hoặc mã truy cập không hợp lệ.');
  end if;

  select * into v_a from public.assignments where id = v_att.assignment_id;
  v_show_answers := (
    v_att.status in ('submitted', 'late')
    and (
      v_a.show_answers_mode = 'after_submit'
      or (v_a.show_answers_mode = 'after_close' and (v_a.status = 'closed' or (v_a.due_at is not null and now() > v_a.due_at)))
    )
  );

  return jsonb_build_object(
    'ok', true,
    'result', jsonb_build_object(
      'id', v_att.id,
      'title', v_a.title,
      'status', v_att.status,
      'isLate', v_att.is_late,
      'autoScore', v_att.auto_score,
      'manualScore', v_att.manual_score,
      'totalScore', v_att.total_score,
      'maxScore', v_att.max_score,
      'gradingStatus', v_att.grading_status,
      'submittedAt', v_att.submitted_at,
      'teacherFeedback', coalesce(v_att.teacher_feedback, ''),
      'showAnswers', v_show_answers,
      'itemResults', case when v_show_answers then v_att.item_results else '[]'::jsonb end,
      'manualGrades', case when v_show_answers then v_att.manual_grades else '{}'::jsonb end,
      'questions', case when v_show_answers then v_att.question_snapshot else public.lc_strip_answers(v_att.question_snapshot) end,
      'answers', v_att.answers
    )
  );
end;
$$;

-- ============================================================================
-- 9. RPC GIÁO VIÊN: THỐNG KÊ TRỰC TIẾP (POLLING 5S QUA HEADER x-teacher-token)
-- ============================================================================

create or replace function public.teacher_get_assignment_stats(
  p_assignment_id text,
  p_class_id text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_a public.assignments%rowtype;
  v_students jsonb;
  v_attempts jsonb;
begin
  if not public.is_teacher_request() then
    return jsonb_build_object('ok', false, 'error', 'Không có quyền giáo viên (token hết hạn hoặc không hợp lệ).');
  end if;

  select * into v_a from public.assignments where id = p_assignment_id and deleted_at is null;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'Không tìm thấy bài tập.');
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', s.id,
    'fullName', s.full_name,
    'group', coalesce(s.group_name, ''),
    'code', coalesce(s.student_code, ''),
    'classId', s.class_id
  ) order by s.full_name), '[]'::jsonb)
  into v_students
  from public.students s
  join public.assignment_classes ac
    on ac.class_id = s.class_id
   and ac.assignment_id = p_assignment_id
   and ac.deleted_at is null
  where s.deleted_at is null
    and (coalesce(p_class_id, '') = '' or s.class_id = p_class_id);

  select coalesce(jsonb_agg(jsonb_build_object(
    'id', t.id,
    'assignmentId', t.assignment_id,
    'assignmentVersion', t.assignment_version,
    'classId', t.class_id,
    'studentId', t.student_id,
    'attemptNumber', t.attempt_number,
    'status', t.status,
    'isLate', t.is_late,
    'autoScore', t.auto_score,
    'manualScore', t.manual_score,
    'totalScore', t.total_score,
    'maxScore', t.max_score,
    'gradingStatus', t.grading_status,
    'itemResults', t.item_results,
    'manualGrades', t.manual_grades,
    'answers', t.answers,
    'questionSnapshot', t.question_snapshot,
    'teacherFeedback', coalesce(t.teacher_feedback, ''),
    'startedAt', t.started_at,
    'submittedAt', t.submitted_at,
    'updatedAt', t.updated_at
  ) order by coalesce(t.submitted_at, t.started_at) desc), '[]'::jsonb)
  into v_attempts
  from public.assignment_attempts t
  where t.assignment_id = p_assignment_id
    and t.deleted_at is null
    and (coalesce(p_class_id, '') = '' or t.class_id = p_class_id);

  return jsonb_build_object(
    'ok', true,
    'serverTime', now(),
    'assignment', jsonb_build_object(
      'id', v_a.id,
      'title', v_a.title,
      'status', v_a.status,
      'version', v_a.version,
      'totalPoints', v_a.total_points,
      'questionsSnapshot', v_a.questions_snapshot
    ),
    'students', v_students,
    'attempts', v_attempts
  );
end;
$$;

-- Chấm điểm câu tự luận phía server (chỉ giáo viên có token hợp lệ)
create or replace function public.teacher_grade_essay(
  p_attempt_id text,
  p_manual_grades jsonb,
  p_teacher_feedback text default ''
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_att public.assignment_attempts%rowtype;
  v_manual_total numeric := 0;
  v_k text;
  v_v jsonb;
begin
  if not public.is_teacher_request() then
    return jsonb_build_object('ok', false, 'error', 'Không có quyền giáo viên.');
  end if;

  select * into v_att from public.assignment_attempts where id = p_attempt_id and deleted_at is null for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'Không tìm thấy bài nộp.');
  end if;

  for v_k, v_v in select * from jsonb_each(coalesce(p_manual_grades, '{}'::jsonb)) loop
    v_manual_total := v_manual_total + greatest(0, coalesce((v_v #>> '{}')::numeric, 0));
  end loop;

  update public.assignment_attempts
  set manual_grades = coalesce(p_manual_grades, '{}'::jsonb),
      manual_score = round(v_manual_total, 2),
      total_score = round(least(max_score, auto_score + v_manual_total), 2),
      grading_status = 'graded',
      teacher_feedback = coalesce(p_teacher_feedback, ''),
      updated_at = now()
  where id = p_attempt_id
  returning * into v_att;

  return jsonb_build_object(
    'ok', true,
    'attempt', jsonb_build_object(
      'id', v_att.id,
      'autoScore', v_att.auto_score,
      'manualScore', v_att.manual_score,
      'totalScore', v_att.total_score,
      'maxScore', v_att.max_score,
      'gradingStatus', v_att.grading_status,
      'teacherFeedback', v_att.teacher_feedback
    )
  );
end;
$$;

-- ============================================================================
-- 10. CẤP QUYỀN THỰC THI RPC CHO ANON (CÁC HÀM ĐÃ TỰ KIỂM TRA BẢO MẬT BÊN TRONG)
-- ============================================================================

grant execute on function public.vn_normalize(text) to anon, authenticated;
grant execute on function public.verify_teacher_pin(text) to anon, authenticated;
grant execute on function public.change_teacher_pin(text, text) to anon, authenticated;
grant execute on function public.logout_teacher_session(text) to anon, authenticated;
grant execute on function public.student_lookup_profile(text, text, text) to anon, authenticated;
grant execute on function public.student_list_assignments(text) to anon, authenticated;
grant execute on function public.student_verify_for_assignment(text, text, text, text, text, text) to anon, authenticated;
grant execute on function public.student_start_attempt(text, text, text, text, text) to anon, authenticated;
grant execute on function public.student_save_attempt_draft(text, text, jsonb) to anon, authenticated;
grant execute on function public.student_submit_attempt(text, text, jsonb, text) to anon, authenticated;
grant execute on function public.student_get_attempt_result(text, text) to anon, authenticated;
grant execute on function public.teacher_get_assignment_stats(text, text) to anon, authenticated;
grant execute on function public.teacher_grade_essay(text, jsonb, text) to anon, authenticated;
